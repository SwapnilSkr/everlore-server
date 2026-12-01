/** world_text_translations — a listed world's shown text per language, for Explore search only.
 *  `_id` is `${templateId}:${lang}`. Written by the fill script and the publish warm; read by search. */
import type { ObjectId } from 'mongodb'

export const WORLD_TEXT_TRANSLATIONS_COLLECTION = 'world_text_translations'
export interface WorldTextTranslationDoc { _id: string; template_id: ObjectId; lang: string; title: string; description: string; updated_at: Date }
