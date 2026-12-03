import type { NextConfig } from "next";

// Static export: the daemon serves these files; there is no Node server for the UI.
const config: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  poweredByHeader: false,
  reactStrictMode: true,
};
export default config;
