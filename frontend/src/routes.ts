import { Route } from "@effect/ui"
import { Schema } from "effect"

export const AppRoute = Route.union({
  Home: Route.make("/"),
  Stop: Route.make("/stops/:id", { params: { id: Schema.String } }),
  Vehicle: Route.make("/vehicles/:id", { params: { id: Schema.String } }),
  Trip: Route.make("/trips/:id", { params: { id: Schema.String } }),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type
