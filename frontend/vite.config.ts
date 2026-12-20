import { defineConfig } from "vite"
import { VitePWA } from "vite-plugin-pwa"

export default defineConfig({
  plugins: [
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      devOptions: {
        enabled: true
      },
      manifest: {
        name: "Public transit",
        short_name: "Transit",
        display: "standalone",
        start_url: "/",
        background_color: "#f2f3f0",
        theme_color: "#f2f3f0",
        icons: [
          {
            src: "/icon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "any maskable"
          }
        ]
      },
      workbox: {
        skipWaiting: true,
        clientsClaim: true,
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        globPatterns: ["**/*.{js,html,css,ico,png,svg,woff,woff2}"],
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/tiles\.openfreemap\.org\/planet\/.+\.pbf$/,
            handler: "CacheFirst",
            options: {
              cacheName: "map-tiles",
              expiration: { maxEntries: 2000, maxAgeSeconds: 14 * 24 * 60 * 60, purgeOnQuotaError: true }
            }
          },
          {
            urlPattern: /^https:\/\/tiles\.openfreemap\.org\/(styles|fonts|sprites|natural_earth)\//,
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "map-assets",
              expiration: { maxEntries: 500, purgeOnQuotaError: true }
            }
          }
        ]
      }
    })
  ],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8000"
    },
  },
  clearScreen: false
})
