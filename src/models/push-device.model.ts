import type { ObjectId } from 'mongodb'

export interface PushDeviceDoc {
  player_id: ObjectId
  token: string
  platform: 'android'
  tz_offset_minutes?: number
  /** The phone's app language code when not English (`pt`/`es`); absent for English, never null. */
  app_language?: string
  updated_at: Date
}
