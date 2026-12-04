import { Controller, Get, Inject, Module, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { describeAsset, listAssets } from "@wpay/config";
import type { AssetListResponse } from "@wpay/types";
import { APP_CONFIG, type AppConfig } from "../config";
import { Public } from "../common";

/**
 * Public asset catalogue. Assets are identified by contract id or `native`;
 * the catalogue supplies code, issuer, network and verification so a client
 * never has to infer an asset from a ticker. Unknown contracts are returned as
 * unverified rather than hidden, so a checkout can explain why it refuses them.
 */
@ApiTags("assets")
@Controller("assets")
export class AssetsController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  @Public()
  @Get()
  list(@Query("code") code?: string, @Query("token") token?: string): AssetListResponse {
    const network = this.config.network.name;
    if (token) {
      return { network, items: [describeAsset(network, token)] };
    }
    const items = listAssets(network)
      .filter((asset) => !code || asset.code.toUpperCase() === code.toUpperCase())
      .map((asset) => describeAsset(network, asset.contractId ?? "native"));
    return { network, items };
  }
}

@Module({ controllers: [AssetsController] })
export class AssetsModule {}
