import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  allowedDevOrigins: ["127.0.0.1"],
  // An advisory must not fail a build after restart.sh has stopped the desk.
  experimental: { agentUpgrade: false },
  serverExternalPackages: [
    "@pump-fun/pump-sdk",
    "@pump-fun/pump-swap-sdk",
    "@coral-xyz/anchor",
    "@solana/web3.js",
    "@solana/spl-token",
  ],
};

export default nextConfig;
