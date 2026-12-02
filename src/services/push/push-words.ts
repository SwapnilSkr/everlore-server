/**
 * THE PUSH WORDS a phone reads in its own language (§5 of
 * `everlore-docs/phases/app-language.md`).
 *
 * A push is sent with no request of the player's, so the server cannot ask which
 * language the app is in: the device row keeps the language the app last sent on
 * its own requests. Every word below is authored, never written by a model, and
 * English is the fallback for anything that is not an enabled code.
 */

export type PushWordKey =
  | 'film_ready'
  | 'story_reply_named'
  | 'story_reply'
  | 'group_direct'
  | 'group_selfie'
  | 'app_update_title'
  | 'app_update_body'
  | 'whats_new_body'

export const PUSH_WORDS: Readonly<Record<'en' | 'pt' | 'es', Readonly<Record<PushWordKey, string>>>> = {
  en: { film_ready: 'Your film is ready', story_reply_named: '{name} replied', story_reply: 'Your story has moved on', group_direct: '{name} sent you a message', group_selfie: '{name} sent you a picture', app_update_title: 'A new Everlore is here', app_update_body: 'New stories and fixes are waiting', whats_new_body: 'See what changed in Everlore' },
  pt: { film_ready: 'Seu vídeo está pronto', story_reply_named: '{name} respondeu', story_reply: 'Sua história seguiu em frente', group_direct: '{name} te mandou uma mensagem', group_selfie: '{name} te mandou uma foto', app_update_title: 'Chegou um novo Everlore', app_update_body: 'Novas histórias e melhorias esperando por você', whats_new_body: 'Veja o que mudou no Everlore' },
  es: { film_ready: 'Tu video está listo', story_reply_named: '{name} respondió', story_reply: 'Tu historia siguió adelante', group_direct: '{name} te envió un mensaje', group_selfie: '{name} te envió una foto', app_update_title: 'Llegó un nuevo Everlore', app_update_body: 'Te esperan nuevas historias y mejoras', whats_new_body: 'Mira qué cambió en Everlore' },
}

/** `code` is a device's stored app language; anything else is English. `{name}` is replaced literally (split/join, never a regex or `$` pattern). */
export function pushWords(code: string | undefined, key: PushWordKey, name?: string): string {
  const table = code === 'pt' || code === 'es' ? PUSH_WORDS[code] : PUSH_WORDS.en
  const text = table[key]
  return name === undefined ? text : text.split('{name}').join(name)
}
