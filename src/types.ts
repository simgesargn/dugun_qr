export type FeatureAvailability =
  | {
      readonly enabled: true
    }
  | {
      readonly enabled: false
      readonly reason: string
    }
