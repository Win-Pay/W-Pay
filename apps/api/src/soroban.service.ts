import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Address, Transaction, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { resolveRpcUrls, rpcResilienceFromEnv } from "@wpay/config";
import {
  RpcAbortError,
  SorobanGateway,
  calls,
  keypairSigner,
  scv,
  type RpcEndpointHealth,
  type RpcHealthReport,
  type WalletSigner,
} from "@wpay/sdk";
import type { TransactionIntent } from "@wpay/types";
import { serializeBigInts } from "./common";
import { APP_CONFIG, type AppConfig } from "./config";
import { SETTLEMENT_OPERATOR_METHODS, withSigningPolicy } from "./operator-signer";
import { txWaitMs } from "./tx-wait";

export interface VerifiedPayment {
  txHash: string;
  ledger: number;
  contractPaymentId: bigint;
  payer: string;
  merchantId: bigint;
  token: string;
  amount: bigint;
  fee: bigint;
  memo: string;
  /** Ledger close time reported by RPC; used to enforce invoice expiry. */
  createdAt: Date | null;
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return null;
}
function asAddress(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}


/**
 * Stellar RPC reports `createdAt` as a Unix-seconds string (e.g. "1752721821"),
 * despite the SDK typing it as a number. Accept both plus ISO 8601 so a schema
 * change cannot silently disable ledger-time expiry.
 */
function toRpcDate(value: unknown): Date | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value * 1000);
  }
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) {
      const seconds = Number(value);
      return Number.isSafeInteger(seconds) ? new Date(seconds * 1000) : null;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed);
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Builds unsigned Soroban transactions for client wallets.
 *
 * Nothing here fakes a submission: when the required contracts are not
 * configured the method returns `null` and the API records the request as
 * pending. `submit` only returns after the network reports a final status.
 */
@Injectable()
export class SorobanService {
  private readonly logger = new Logger("soroban");
  readonly gateway: SorobanGateway;
  readonly configured: boolean;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    const rpcUrls =
      this.config.rpcUrls && this.config.rpcUrls.length > 0
        ? this.config.rpcUrls
        : resolveRpcUrls(this.config.env, this.config.network);
    const rpc =
      this.config.rpc ?? rpcResilienceFromEnv(this.config.env);
    this.gateway = new SorobanGateway({
      rpcUrls,
      networkPassphrase: this.config.network.networkPassphrase,
      contracts: this.config.contracts,
      rpc,
    });
    this.configured = Boolean(this.config.contracts.paymentRouter);
    if (!this.configured) {
      this.logger.warn(
        "no CONTRACT_PAYMENT_ROUTER_ID set: payment intents will be recorded without an on-chain transaction",
      );
    }
  }

  has(name: Parameters<SorobanGateway["hasContract"]>[0]): boolean {
    return this.gateway.hasContract(name);
  }

  async feeBpsFor(ownerAddress: string): Promise<number> {
    if (!this.gateway.hasContract("feeManager")) {
      throw new ServiceUnavailableException(
        "FeeManager is not configured; on-chain fee quotes are unavailable",
      );
    }
    let value: unknown;
    try {
      value = await this.gateway.read<unknown>({
        contract: "feeManager",
        method: "fee_bps_for",
        args: [scv.address(ownerAddress)],
        source: ownerAddress,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`failed to read effective FeeManager rate: ${message}`);
      throw new ServiceUnavailableException("could not read the authoritative on-chain fee rate");
    }
    const bps = toBigInt(value);
    if (bps === null || bps < 0n || bps > 1_000n) {
      throw new ServiceUnavailableException("FeeManager returned an invalid basis-point rate");
    }
    return Number(bps);
  }

  /** Unregistered merchants use the explicit DB fallback; registered merchants always read FeeManager. */
  effectiveFeeBps(merchant: {
    ownerAddress: string;
    registryId: bigint | null;
    feeBps: number;
  }): Promise<number> {
    return merchant.registryId === null
      ? Promise.resolve(merchant.feeBps)
      : this.feeBpsFor(merchant.ownerAddress);
  }

  /** Live RPC probe used by readiness checks; never throws. */
  async rpcHealth(timeoutMs = 3_000): Promise<"up" | "down" | "not_configured"> {
    if (!this.configured) return "not_configured";
    try {
      if (typeof this.gateway.checkHealth === "function") {
        const report = await this.gateway.checkHealth(timeoutMs);
        if (report.status === "down") {
          this.logger.warn(
            `soroban RPC health check failed on all endpoints: ${report.lastError ?? "no endpoint responded"}`,
          );
          return "down";
        }
        return "up";
      }
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new RpcAbortError(`soroban rpc timeout after ${timeoutMs}ms`)),
        timeoutMs,
      );
      try {
        await Promise.race([
          this.gateway.server.getLatestLedger({
            signal: controller.signal,
            timeoutMs,
            maxAttempts: 1,
          }),
          new Promise((_, reject) => {
            if (controller.signal.aborted) {
              reject(new RpcAbortError("soroban rpc timeout"));
              return;
            }
            controller.signal.addEventListener(
              "abort",
              () => reject(new RpcAbortError("soroban rpc timeout")),
              { once: true },
            );
          }),
        ]);
        return "up";
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      this.logger.warn(
        `soroban RPC health check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return "down";
    }
  }

  /** Per-endpoint circuit/health snapshot for observability. */
  rpcEndpointHealth(): RpcEndpointHealth[] {
    return typeof this.gateway.getEndpointHealth === "function"
      ? this.gateway.getEndpointHealth()
      : [];
  }

  rpcHealthReport(): RpcHealthReport | null {
    return typeof this.gateway.getHealth === "function" ? this.gateway.getHealth() : null;
  }

  /**
   * Signer for automated flows (settlement execution). It only signs calls to
   * the settlement manager's operator methods; see `operator-signer.ts`.
   */
  operatorSigner(): WalletSigner | null {
    if (!this.config.sorobanSourceSecret) return null;
    if (this.config.env.NODE_ENV === "production") {
      this.logger.warn(
        "operator key is loaded from SOROBAN_SOURCE_SECRET in production; prefer an external signer or HSM (docs/KEY_MANAGEMENT.md)",
      );
    }
    const settlementManager = this.config.contracts.settlementManager;
    return withSigningPolicy(
      keypairSigner(this.config.sorobanSourceSecret, this.config.network.networkPassphrase),
      {
        contracts: settlementManager ? [settlementManager] : [],
        methods: SETTLEMENT_OPERATOR_METHODS,
      },
      (decision) => {
        if (decision.allowed) {
          this.logger.log(`operator signing allowed: ${decision.contract} ${decision.method}`);
        } else {
          this.logger.warn(`operator signing denied: ${decision.reason}`);
        }
      },
    );
  }

  private async intent(
    contract: Parameters<SorobanGateway["hasContract"]>[0],
    source: string,
    call: { method: string; args: ReturnType<typeof calls.createPayment>["args"] },
    description: string,
  ): Promise<TransactionIntent | null> {
    if (!this.gateway.hasContract(contract)) return null;
    try {
      const transaction = await this.gateway.prepareInvocation({
        contract,
        method: call.method,
        args: call.args,
        source,
      });
      return {
        xdr: transaction.toXDR(),
        networkPassphrase: this.config.network.networkPassphrase,
        contractId: this.gateway.contractId(contract),
        method: call.method,
        description,
      };
    } catch (error) {
      this.logger.error(
        `failed to build ${contract}.${call.method}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  paymentIntent(input: {
    payer: string;
    merchantId: bigint;
    token: string;
    amount: bigint;
    memo: string;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "paymentRouter",
      input.payer,
      calls.createPayment(input),
      "Pay merchant through PaymentRouter",
    );
  }

  setDefaultFeeIntent(caller: string, bps: number): Promise<TransactionIntent | null> {
    return this.intent(
      "feeManager",
      caller,
      calls.setDefaultFee(caller, bps),
      "Update FeeManager default fee",
    );
  }

  setMerchantFeeIntent(
    caller: string,
    merchant: string,
    bps: number | null,
  ): Promise<TransactionIntent | null> {
    return this.intent(
      "feeManager",
      caller,
      calls.setMerchantFee(caller, merchant, bps),
      bps === null ? "Clear FeeManager merchant fee override" : "Set FeeManager merchant fee override",
    );
  }

  /**
   * @deprecated Invoices settle through PaymentRouter memos (see
   * docs/ARCHITECTURE.md "Invoice lifecycle"); no API flow calls this.
   */
  invoiceIntent(input: {
    owner: string;
    merchantId: bigint;
    token: string;
    amount: bigint;
    dueAt: number;
    memo: string;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "invoiceManager",
      input.owner,
      calls.createInvoice(input),
      "Create invoice on chain",
    );
  }

  escrowIntent(input: {
    payer: string;
    payee: string;
    arbiter: string;
    token: string;
    amount: bigint;
    releaseAt: number;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "escrowManager",
      input.payer,
      calls.createEscrow(input),
      "Fund escrow",
    );
  }

  releaseEscrowIntent(caller: string, escrowId: bigint): Promise<TransactionIntent | null> {
    return this.intent("escrowManager", caller, calls.releaseEscrow(caller, escrowId), "Release escrow");
  }

  resolveEscrowIntent(
    arbiter: string,
    escrowId: bigint,
    releaseToPayee: boolean,
  ): Promise<TransactionIntent | null> {
    return this.intent(
      "escrowManager",
      arbiter,
      calls.resolveEscrow(arbiter, escrowId, releaseToPayee),
      "Resolve escrow dispute",
    );
  }

  createPlanIntent(input: {
    owner: string;
    merchantId: bigint;
    token: string;
    amount: bigint;
    intervalSecs: number;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "subscriptionManager",
      input.owner,
      calls.createPlan(input),
      "Create subscription plan",
    );
  }

  refundEscrowIntent(caller: string, escrowId: bigint): Promise<TransactionIntent | null> {
    return this.intent("escrowManager", caller, calls.refundEscrow(caller, escrowId), "Refund escrow");
  }

  disputeEscrowIntent(caller: string, escrowId: bigint): Promise<TransactionIntent | null> {
    return this.intent("escrowManager", caller, calls.disputeEscrow(caller, escrowId), "Dispute escrow");
  }

  approveRefundIntent(settlement: string, refundId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "refundManager",
      settlement,
      calls.approveRefund(settlement, refundId),
      "Approve refund",
    );
  }

  rejectRefundIntent(
    settlement: string,
    refundId: bigint,
    reason: string,
  ): Promise<TransactionIntent | null> {
    return this.intent(
      "refundManager",
      settlement,
      calls.rejectRefund(settlement, refundId, reason),
      "Reject refund",
    );
  }

  subscribeIntent(input: {
    subscriber: string;
    planId: bigint;
    cycles: number;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "subscriptionManager",
      input.subscriber,
      calls.subscribe(input),
      "Subscribe (prepaid cycles)",
    );
  }

  cancelSubscriptionIntent(subscriber: string, subscriptionId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "subscriptionManager",
      subscriber,
      calls.cancelSubscription(subscriber, subscriptionId),
      "Cancel subscription",
    );
  }

  topUpSubscriptionIntent(
    subscriber: string,
    subscriptionId: bigint,
    cycles: number,
  ): Promise<TransactionIntent | null> {
    return this.intent(
      "subscriptionManager",
      subscriber,
      calls.topUpSubscription(subscriber, subscriptionId, cycles),
      "Top up subscription",
    );
  }

  approveMerchantIntent(operator: string, merchantId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "merchantRegistry",
      operator,
      calls.approveMerchant(operator, merchantId),
      "Approve merchant on chain",
    );
  }

  suspendMerchantIntent(operator: string, merchantId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "merchantRegistry",
      operator,
      calls.suspendMerchant(operator, merchantId),
      "Suspend merchant on chain",
    );
  }

  reactivateMerchantIntent(operator: string, merchantId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "merchantRegistry",
      operator,
      calls.reactivateMerchant(operator, merchantId),
      "Reactivate merchant on chain",
    );
  }

  registerMerchantIntent(input: {
    owner: string;
    settlement: string;
    name: string;
    feeBps: number;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "merchantRegistry",
      input.owner,
      calls.registerMerchant(input),
      "Register merchant on chain",
    );
  }

  updateMerchantSettlementIntent(
    owner: string,
    merchantId: bigint,
    settlement: string,
  ): Promise<TransactionIntent | null> {
    return this.intent(
      "merchantRegistry",
      owner,
      calls.updateMerchantSettlement(owner, merchantId, settlement),
      "Update merchant settlement address",
    );
  }

  pauseAllIntent(admin: string): Promise<TransactionIntent | null> {
    return this.intent("emergencyPause", admin, calls.pauseAll(admin), "Pause all contracts");
  }

  unpauseAllIntent(admin: string): Promise<TransactionIntent | null> {
    return this.intent("emergencyPause", admin, calls.unpauseAll(admin), "Unpause all contracts");
  }

  openSettlementWindowIntent(input: {
    operator: string;
    token: string;
    periodStart: number;
    periodEnd: number;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "settlementManager",
      input.operator,
      calls.openSettlementWindow(input),
      "Open settlement window",
    );
  }

  addSettlementEntryIntent(input: {
    operator: string;
    windowId: bigint;
    payee: string;
    amount: bigint;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "settlementManager",
      input.operator,
      calls.addSettlementEntry(input),
      "Add settlement entry",
    );
  }

  closeSettlementWindowIntent(operator: string, windowId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "settlementManager",
      operator,
      calls.closeSettlementWindow(operator, windowId),
      "Close settlement window",
    );
  }

  executeSettlementWindowIntent(operator: string, windowId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "settlementManager",
      operator,
      calls.executeSettlementWindow(operator, windowId),
      "Execute settlement window",
    );
  }

  cancelSettlementWindowIntent(admin: string, windowId: bigint): Promise<TransactionIntent | null> {
    return this.intent(
      "settlementManager",
      admin,
      calls.cancelSettlementWindow(admin, windowId),
      "Cancel settlement window",
    );
  }

  fundSettlementPoolIntent(input: {
    from: string;
    token: string;
    amount: bigint;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "settlementManager",
      input.from,
      calls.fundSettlementPool(input),
      "Fund settlement pool",
    );
  }

  withdrawIntent(input: {
    admin: string;
    token: string;
    to: string;
    amount: bigint;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "treasuryVault",
      input.admin,
      calls.withdrawTreasury(input),
      "Withdraw from treasury",
    );
  }

  requestRefundIntent(input: {
    payer: string;
    paymentId: bigint;
    amount: bigint;
    reason: string;
  }): Promise<TransactionIntent | null> {
    return this.intent(
      "refundManager",
      input.payer,
      calls.requestRefund(input),
      "Request refund on chain",
    );
  }

  /**
   * Verifies that a successful transaction is exactly the payment this API
   * expects: the PaymentRouter invocation args must match, and the PaymentRouter
   * `payment` event in the same transaction must match the invocation and the
   * caller's expected values. Returns null instead of guessing.
   */
  async verifyPaymentTransaction(
    txHash: string,
    ledger: number,
    expected?: {
      payer?: string;
      merchantId: bigint;
      token: string;
      amount: bigint;
      memo?: string;
    },
  ): Promise<VerifiedPayment | null> {
    if (!this.has("paymentRouter")) return null;
    const contractId = this.gateway.contractId("paymentRouter");

    const response = await this.gateway.server.getTransaction(txHash);
    if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) return null;
    if (!("envelopeXdr" in response) || !response.envelopeXdr) return null;
    const createdAt = toRpcDate(response.createdAt);

    const transaction = TransactionBuilder.fromXDR(
      response.envelopeXdr,
      this.config.network.networkPassphrase,
    );
    if (!(transaction instanceof Transaction)) return null;
    const operation = transaction.operations.find((entry) => entry.type === "invokeHostFunction");
    if (!operation || operation.type !== "invokeHostFunction") return null;

    const invocation = operation.func.invokeContract();
    if (Address.fromScAddress(invocation.contractAddress()).toString() !== contractId) return null;
    if (invocation.functionName().toString() !== "create_payment") return null;

    const args = invocation.args().map((arg) => scValToNative(arg));
    const [argPayer, argMerchant, argToken, argAmount, argMemo] = args;
    const payerArg = typeof argPayer === "string" ? argPayer : null;
    const merchantArg = toBigInt(argMerchant);
    const tokenArg = typeof argToken === "string" ? argToken : null;
    const amountArg = toBigInt(argAmount);
    // create_payment always carries a memo string. Rejecting a transaction
    // without one prevents an unrelated payment being linked to an invoice.
    const memoArg = typeof argMemo === "string" ? argMemo : null;
    if (!payerArg || merchantArg === null || !tokenArg || amountArg === null || memoArg === null) {
      return null;
    }

    if (
      expected &&
      ((expected.payer !== undefined && payerArg !== expected.payer) ||
        merchantArg !== expected.merchantId ||
        tokenArg !== expected.token ||
        amountArg !== expected.amount ||
        (expected.memo !== undefined && memoArg !== expected.memo))
    ) {
      return null;
    }

    const isPaymentEvent = (candidate: rpc.Api.EventResponse): boolean => {
      const kindTopic = candidate.topic[0];
      return (
        candidate.txHash === txHash &&
        candidate.topic.length > 1 &&
        kindTopic !== undefined &&
        scValToNative(kindTopic) === "payment"
      );
    };

    let eventResponse: rpc.Api.GetEventsResponse | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      eventResponse = await this.gateway.server.getEvents({
        startLedger: ledger,
        // Some RPC providers return no events for an exact single-ledger range.
        endLedger: ledger + 5,
        filters: [{ type: "contract", contractIds: [contractId] }],
        limit: 200,
      });
      if ((eventResponse.events ?? []).some(isPaymentEvent)) break;
      await sleep(500);
    }

    const event = (eventResponse?.events ?? []).find(isPaymentEvent);
    if (!event) return null;

    const paymentIdTopic = event.topic[1];
    if (paymentIdTopic === undefined) return null;
    const contractPaymentId = toBigInt(scValToNative(paymentIdTopic));
    const data = scValToNative(event.value);
    if (contractPaymentId === null || !Array.isArray(data)) return null;
    const [eventPayer, eventMerchant, eventAmount, eventFee, eventToken] = data;
    const payer = typeof eventPayer === "string" ? eventPayer : null;
    const merchantId = toBigInt(eventMerchant);
    const amount = toBigInt(eventAmount);
    const fee = toBigInt(eventFee);
    // Newly deployed contracts include the token in the event payload. Older
    // deployments omit it; the invocation token above already binds the
    // transaction, so absence is tolerated while a mismatching token is not.
    const eventTokenValue = eventToken === undefined ? undefined : asAddress(eventToken);
    if (
      !payer ||
      merchantId === null ||
      amount === null ||
      fee === null ||
      (eventToken !== undefined && !eventTokenValue)
    ) {
      return null;
    }
    if (eventTokenValue !== undefined && eventTokenValue !== tokenArg) return null;

    if (
      payer !== payerArg ||
      merchantId !== merchantArg ||
      amount !== amountArg ||
      (expected !== undefined &&
        ((expected.payer !== undefined && payer !== expected.payer) ||
          merchantId !== expected.merchantId ||
          amount !== expected.amount ||
          (expected.memo !== undefined && memoArg !== expected.memo)))
    ) {
      return null;
    }

    return {
      txHash,
      ledger,
      contractPaymentId,
      payer,
      merchantId,
      token: tokenArg,
      amount,
      fee,
      memo: memoArg,
      createdAt,
    };
  }

  /**
   * Submits a wallet-signed XDR and waits for the final ledger status, for at
   * most `txWaitMs()`. `NOT_FOUND` with `pending: true` means the wait ran out,
   * not that the transaction failed: keep the hash and check it again instead
   * of submitting the envelope a second time.
   */
  async submit(signedXdr: string): Promise<{
    hash: string;
    status: "SUCCESS" | "FAILED" | "NOT_FOUND";
    pending?: true;
    ledger?: number;
    returnValue?: unknown;
  }> {
    try {
      TransactionBuilder.fromXDR(signedXdr, this.config.network.networkPassphrase);
    } catch {
      throw new BadRequestException("invalid signed transaction envelope");
    }
    const submitted = await this.gateway.submit(signedXdr);
    const outcome = await this.gateway.awaitTransaction(submitted.hash, txWaitMs());
    return {
      hash: submitted.hash,
      status: outcome.status,
      ...(outcome.status === "NOT_FOUND" ? { pending: true as const } : {}),
      ledger: "ledger" in outcome ? outcome.ledger : undefined,
      returnValue:
        outcome.status === "SUCCESS" ? serializeBigInts(outcome.returnValue) : undefined,
    };
  }
}
