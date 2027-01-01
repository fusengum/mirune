import { describe, expect, it } from 'vitest';
import { isDiscordWebhookUrl } from './discord-webhook';

describe('isDiscordWebhookUrl', () => {
  it('DiscordのWebhookの形を通す', () => {
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/abc')).toBe(true);
    expect(isDiscordWebhookUrl('https://discordapp.com/api/webhooks/123/a-B_9')).toBe(true);
    expect(isDiscordWebhookUrl('https://ptb.discord.com/api/webhooks/1/abc')).toBe(true);
    expect(isDiscordWebhookUrl('https://canary.discord.com/api/webhooks/1/abc')).toBe(true);
    expect(isDiscordWebhookUrl('https://canary.discordapp.com/api/webhooks/1/abc')).toBe(true);
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/abc/')).toBe(true);
  });

  it('https以外と、ほかのホストは通さない', () => {
    expect(isDiscordWebhookUrl('http://discord.com/api/webhooks/1/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com.evil.example/api/webhooks/1/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://evil.discord.com/api/webhooks/1/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.gg/api/webhooks/1/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://user@discord.com/api/webhooks/1/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com:8443/api/webhooks/1/abc')).toBe(false);
  });

  it('パスの形が違うもの、クエリ・フラグメントの付いたものは通さない', () => {
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/abc/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/abc/extra')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/a%2Fb')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/abc?wait=true')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/abc?')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/abc#x')).toBe(false);
    expect(isDiscordWebhookUrl('not a url')).toBe(false);
    expect(isDiscordWebhookUrl('')).toBe(false);
  });
});
