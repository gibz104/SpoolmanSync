import './usage/test-fixtures';
import { it, expect } from 'vitest';
import prisma from '@/lib/db';
import {
  getOrCreateWebhookSecret,
  getWebhookSecret,
  regenerateWebhookSecret,
  getUseHaSecrets,
  setUseHaSecrets,
} from './webhook-secret';

it('gives concurrent callers the one secret the database holds', async () => {
  await prisma.settings.deleteMany({ where: { key: 'webhook_secret' } });
  const secrets = await Promise.all(Array.from({ length: 8 }, () => getOrCreateWebhookSecret()));
  expect(new Set(secrets).size).toBe(1);
  expect(secrets[0]).toBe(await getWebhookSecret());
  expect(await getOrCreateWebhookSecret()).toBe(secrets[0]);
});

it('regenerates the webhook secret with a new 64-char hex value (#110)', async () => {
  const first = await getOrCreateWebhookSecret();
  const rotated = await regenerateWebhookSecret();
  expect(rotated).toMatch(/^[0-9a-f]{64}$/);
  expect(rotated).not.toBe(first);
  expect(await getWebhookSecret()).toBe(rotated);
});

it('persists the use_ha_secrets preference defaulting to false (#110)', async () => {
  await prisma.settings.deleteMany({ where: { key: 'use_ha_secrets' } });
  expect(await getUseHaSecrets()).toBe(false);
  await setUseHaSecrets(true);
  expect(await getUseHaSecrets()).toBe(true);
  await setUseHaSecrets(false);
  expect(await getUseHaSecrets()).toBe(false);
});
