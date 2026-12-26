/**
 * @module channels/whatsapp
 *
 * WhatsApp Business API channel (Meta Cloud API).
 * Used when you call: `agent.connectChannel('whatsapp', { ... })`
 *
 * Requires the 'web' channel to be mounted first (it shares the Express server).
 * Webhook endpoint: POST /whatsapp/webhook
 *
 * Unlike Telegram/Discord/Slack (see progressReporter.ts), this channel does
 * not show live tool-call progress on a long reply - the Cloud API has no
 * edit-message endpoint, so there's no way to post a placeholder and update
 * it in place the way the others do. A reply here only appears once the
 * whole agent turn is done, same as before that feature existed.
 */

import fs from 'fs/promises';
import type { SvaraAgent, SvaraChannel } from '../core/agent.js';
import type { IncomingMessage, ChannelName, Attachment } from '../core/types.js';
import { getRegisteredFile } from '../tools/builtin/sendFile.js';
import { transcribeVoice, voiceMessageText, voiceNoteFor, wantsVoiceReply } from '../media/voice.js';
import type express from 'express';

export interface WhatsAppChannelConfig {
  /** WhatsApp Cloud API access token */
  token: string;
  /** Your WhatsApp Phone Number ID */
  phoneId: string;
  /** Token to verify the webhook with Meta */
  verifyToken: string;
  /** API version, default 'v19.0' */
  apiVersion?: string;
}

interface WAAudioMessage { id: string; from: string; timestamp: string; audio: { id: string; mime_type?: string; voice?: boolean } }

interface WABody {
  object: string;
  entry: Array<{
    changes: Array<{
      value: {
        messages?: Array<{
          id: string; from: string; timestamp: string;
          type: string; text?: { body: string };
          audio?: { id: string; mime_type?: string; voice?: boolean };
        }>;
      };
    }>;
  }>;
}

export class WhatsAppChannel implements SvaraChannel {
  readonly name: ChannelName = 'whatsapp';

  private agent!: SvaraAgent;
  private readonly apiUrl: string;

  constructor(private config: WhatsAppChannelConfig) {
    if (!config.token || !config.phoneId || !config.verifyToken) {
      throw new Error(
        '[@yesvara/svara] WhatsApp requires: token, phoneId, and verifyToken.'
      );
    }
    const version = config.apiVersion ?? 'v19.0';
    this.apiUrl = `https://graph.facebook.com/${version}/${config.phoneId}`;
  }

  async mount(agent: SvaraAgent): Promise<void> {
    this.agent = agent;

    // Get the web channel's Express app to attach webhook routes
    const webChannel = (agent as unknown as {
      channels: Map<string, { app?: express.Application }>;
    }).channels?.get('web');

    const app = (webChannel as { app?: { post: (...a: unknown[]) => void; get: (...a: unknown[]) => void } })?.app;

    if (!app) {
      console.warn(
        '[@yesvara/svara] WhatsApp: no "web" channel found. ' +
        'Add connectChannel("web", ...) before connectChannel("whatsapp", ...) ' +
        'so the webhook can be mounted.'
      );
      return;
    }

    // Webhook verification
    app.get('/whatsapp/webhook', (req: { query: Record<string, string> }, res: { status: (n: number) => { send: (s: unknown) => void } }) => {
      const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
      if (mode === 'subscribe' && token === this.config.verifyToken) {
        console.log('[@yesvara/svara] WhatsApp webhook verified.');
        res.status(200).send(challenge);
      } else {
        res.status(403).send('Forbidden');
      }
    });

    // Incoming messages
    app.post('/whatsapp/webhook', async (req: { body: WABody }, res: { sendStatus: (n: number) => void }) => {
      res.sendStatus(200); // ack immediately
      if (req.body.object !== 'whatsapp_business_account') return;

      for (const entry of req.body.entry) {
        for (const change of entry.changes) {
          for (const waMsg of change.value.messages ?? []) {
            if (waMsg.type === 'audio' && waMsg.audio?.id) {
              await this.handleAudio(waMsg as WAAudioMessage).catch((err: Error) =>
                console.error('[@yesvara/svara] WhatsApp voice error:', err.message)
              );
              continue;
            }
            if (waMsg.type !== 'text' || !waMsg.text?.body) continue;
            await this.handle(waMsg).catch((err: Error) =>
              console.error('[@yesvara/svara] WhatsApp error:', err.message)
            );
          }
        }
      }
    });

    console.log('[@yesvara/svara] WhatsApp webhook mounted at /whatsapp/webhook');
  }

  async send(to: string, text: string, attachments?: Attachment[]): Promise<void> {
    for (const chunk of this.split(text, 4000)) await this.sendMessage(to, chunk);
    for (const attachment of attachments ?? []) {
      await this.sendDocument(to, attachment).catch((err: Error) =>
        console.error('[@yesvara/svara] WhatsApp document upload failed:', err.message)
      );
    }
  }

  async stop(): Promise<void> { /* HTTP-based, no persistent connection */ }

  private async handleAudio(waMsg: WAAudioMessage): Promise<void> {
    let audio: Buffer;
    try {
      audio = await this.downloadMedia(waMsg.audio.id);
    } catch (err) {
      await this.sendMessage(waMsg.from, "Sorry, I couldn't download that voice message. Please send it again.");
      throw err;
    }
    const mime = (waMsg.audio.mime_type || 'audio/ogg').split(';')[0].trim();
    const heard = await transcribeVoice(this.agent.media, this.agent.voice, audio, { mimeType: mime, filename: mime.includes('ogg') ? 'voice.ogg' : 'audio.mp3' });
    if (!heard.ok) {
      await this.sendMessage(waMsg.from, heard.reason === 'off' || heard.reason === 'no-endpoint'
        ? "I can't listen to voice messages here yet. Please type your message."
        : "Sorry, I couldn't make out that voice message. Could you try again or type it?");
      return;
    }
    await this.handle({ ...waMsg, text: { body: voiceMessageText(heard.text) } }, true);
  }

  /** Media from a webhook is an id: ask for its short-lived URL, then fetch it with the same token. */
  private async downloadMedia(mediaId: string): Promise<Buffer> {
    const version = this.config.apiVersion ?? 'v19.0';
    const meta = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(mediaId)}`, { headers: { Authorization: `Bearer ${this.config.token}` } });
    const info = await meta.json() as { url?: string; error?: { message: string } };
    if (!info.url) throw new Error(`WhatsApp API: ${info.error?.message ?? 'no media url'}`);
    const res = await fetch(info.url, { headers: { Authorization: `Bearer ${this.config.token}` } });
    if (!res.ok) throw new Error(`WhatsApp media download failed (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 25 * 1024 * 1024) throw new Error('voice message larger than 25 MB');
    return buf;
  }

  private async handle(waMsg: { id: string; from: string; timestamp: string; text?: { body: string } }, spoke = false): Promise<void> {
    const message: IncomingMessage = {
      id: waMsg.id,
      sessionId: waMsg.from,
      userId: waMsg.from,
      channel: 'whatsapp',
      text: waMsg.text?.body ?? '',
      timestamp: new Date(parseInt(waMsg.timestamp) * 1000),
      raw: waMsg,
    };

    try {
      const result = await this.agent.receive(message);
      await this.send(waMsg.from, result.response, result.attachments);
      if (wantsVoiceReply(this.agent.voice, spoke) && !result.attachments?.some((a) => a.mimeType?.startsWith('audio/'))) {
        const note = await voiceNoteFor(this.agent.media, this.agent.voice, result.response);
        if (note) await this.sendAudio(waMsg.from, note).catch((err: Error) => console.error('[@yesvara/svara] WhatsApp voice reply failed:', err.message));
      }
    } catch (err) {
      await this.sendMessage(waMsg.from, 'Sorry, something went wrong. Please try again.');
      throw err;
    }
  }

  private async uploadMedia(data: Buffer, mimeType: string, filename: string): Promise<string> {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append('file', new Blob([data], { type: mimeType }), filename);
    const uploadRes = await fetch(`${this.apiUrl}/media`, { method: 'POST', headers: { Authorization: `Bearer ${this.config.token}` }, body: form });
    const uploadData = await uploadRes.json() as { id?: string; error?: { message: string } };
    if (!uploadData.id) throw new Error(`WhatsApp API: ${uploadData.error?.message ?? 'media upload failed'}`);
    return uploadData.id;
  }

  /** An OGG/Opus file goes out as a voice note (played inline, like one the user records). */
  private async sendAudio(to: string, audio: Buffer, mimeType = 'audio/ogg'): Promise<void> {
    const id = await this.uploadMedia(audio, mimeType, mimeType === 'audio/ogg' ? 'reply.ogg' : 'reply.mp3');
    const res = await fetch(`${this.apiUrl}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'audio', audio: { id } }),
    });
    if (!res.ok) {
      const err = await res.json() as { error?: { message: string } };
      throw new Error(`WhatsApp API: ${err.error?.message}`);
    }
  }

  // WhatsApp documents need a media_id, not raw bytes - upload first, then
  // reference that id in the actual message.
  private async sendDocument(to: string, attachment: Attachment): Promise<void> {
    const file = getRegisteredFile(attachment.token);
    if (!file) return;
    const buffer = await fs.readFile(file.absolutePath);
    if (file.mimeType === 'audio/ogg' || file.mimeType === 'audio/mpeg') { await this.sendAudio(to, buffer, file.mimeType); return; }

    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('file', new Blob([buffer], { type: file.mimeType ?? 'application/octet-stream' }), file.filename);
    const uploadRes = await fetch(`${this.apiUrl}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.token}` },
      body: form,
    });
    const uploadData = await uploadRes.json() as { id?: string; error?: { message: string } };
    if (!uploadData.id) throw new Error(`WhatsApp API: ${uploadData.error?.message ?? 'media upload failed'}`);

    const sendRes = await fetch(`${this.apiUrl}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'document',
        document: { id: uploadData.id, filename: file.filename },
      }),
    });
    if (!sendRes.ok) {
      const err = await sendRes.json() as { error?: { message: string } };
      throw new Error(`WhatsApp API: ${err.error?.message}`);
    }
  }

  private async sendMessage(to: string, text: string): Promise<void> {
    const res = await fetch(`${this.apiUrl}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text },
      }),
    });
    if (!res.ok) {
      const err = await res.json() as { error?: { message: string } };
      throw new Error(`WhatsApp API: ${err.error?.message}`);
    }
  }

  private split(text: string, max: number): string[] {
    if (text.length <= max) return [text];
    const chunks: string[] = [];
    let rest = text;
    while (rest.length > 0) { chunks.push(rest.slice(0, max)); rest = rest.slice(max); }
    return chunks;
  }
}
