import { Router } from "@effect/ui"
import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { registerSW } from "virtual:pwa-register"
import { App } from "./App.ts"
import { AppRoute } from "./routes.ts"

const UPDATE_CHECK_MS = 60 * 60 * 1000

registerSW({
  immediate: true,
  onRegisteredSW: (_url, registration) => {
    if (registration === undefined) return
    setInterval(() => registration.update().catch(() => {}), UPDATE_CHECK_MS)
  }
})

const Main = BrowserHost.mount(App, Router.props(AppRoute), document.getElementById("root")!).pipe(
  Layer.provide(BrowserRouter.layer({ routes: AppRoute, scroll: false, focus: false }))
)

Layer.launch(Main).pipe(Effect.runFork)
