/**
 * @module core/toolImages
 * SvaraJS - pictures returned by a tool
 *
 * A tool result is text (JSON) for the model, and the OpenAI tool message cannot carry an image. A tool that needs the
 * model to look at something (a screenshot of a desktop, a rendered page) returns its pictures under TOOL_IMAGES; the
 * agent takes them out of the JSON and shows them to a vision model in a user message right after the tool results.
 * Only the newest such message keeps its pictures (see pruneToolResults), so a long computer-use turn stays small.
 */

import type { LLMImage } from './types.js';

export const TOOL_IMAGES = '__svaraImages';

/** What a tool returns to show the model pictures: `data` stays the text result, `images` are shown to it. */
export function withImages<T extends Record<string, unknown>>(data: T, images: LLMImage[]): T & { [TOOL_IMAGES]: LLMImage[] } {
  return { ...data, [TOOL_IMAGES]: images };
}

/** Splits a tool result into the part the model reads as text and the pictures (if any). */
export function extractToolImages(result: unknown): { result: unknown; images: LLMImage[] } {
  if (!result || typeof result !== 'object' || Array.isArray(result) || !(TOOL_IMAGES in result)) return { result, images: [] };
  const { [TOOL_IMAGES]: raw, ...rest } = result as Record<string, unknown>;
  const images = Array.isArray(raw)
    ? raw.filter((im): im is LLMImage => !!im && typeof (im as LLMImage).base64 === 'string' && typeof (im as LLMImage).mimeType === 'string')
    : [];
  return { result: rest, images };
}
