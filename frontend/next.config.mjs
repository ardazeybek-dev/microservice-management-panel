/** @type {import('next').NextConfig} */
const nextConfig = {
  // Self-contained server output, so the container image needs no node_modules.
  output: "standalone",
};

export default nextConfig;
