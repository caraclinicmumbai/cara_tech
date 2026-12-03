import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep pdfkit out of the webpack bundle so it loads its font data files (.afm)
  // from node_modules at runtime — bundling breaks those file lookups.
  serverExternalPackages: ["pdfkit"],
  // A lender's Delivery Order or a payment slip is attached through a Server Action
  // (§3.4 PAY08). Scans run past the 1 MB default; the billing code caps a file at 5 MB.
  experimental: {
    serverActions: { bodySizeLimit: "6mb" },
  },
  // The online booking widget (§3.2 2.3) is embedded in an iframe on the clinic's own
  // website — and only there. Everything else keeps the browser default.
  async headers() {
    const origins = (process.env.BOOKING_EMBED_ORIGINS ?? "https://caraclinics.com https://www.caraclinics.com").trim();
    return [
      {
        source: "/book/:path*",
        headers: [{ key: "Content-Security-Policy", value: `frame-ancestors 'self' ${origins}` }],
      },
    ];
  },
};

export default nextConfig;
