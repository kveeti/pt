import { Route } from "@effect/ui"
import { Schema } from "effect"

export const AppRoute = Route.union({
  Home: Route.make("/"),
  Stop: Route.make("/stops/:id", { params: { id: Schema.NonEmptyString } }),
  Vehicle: Route.make("/vehicles/:id", { params: { id: Schema.NonEmptyString } }),
  VehicleRoute: Route.make("/vehicles/:id/route", { params: { id: Schema.NonEmptyString } }),
  Trip: Route.make("/trips/:id", { params: { id: Schema.NonEmptyString } }),
  TripRoute: Route.make("/trips/:id/route", { params: { id: Schema.NonEmptyString } }),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type
