const headers = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

/** @type {import('next').NextConfig} */
export default {
  async headers() {
    return [
      {
        // SEP-1 requires the file to be served as text/plain.
        source: "/.well-known/stellar.toml",
        headers: [
          ...headers,
          { key: "Content-Type", value: "text/plain; charset=utf-8" },
        ],
      },
      { source: "/(.*)", headers },
    ];
  },
};
