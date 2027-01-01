import { describe, expect, it } from 'vitest';
import { createDb } from './client';

describe('createDb', () => {
  it('applicationNameをPostgresの接続のapplication_nameに渡す（接続はまだ張らない）', async () => {
    const { db, close } = createDb('postgres://u:p@localhost:5432/d', {
      applicationName: 'mirune-x',
    });
    expect(db.$client.options.connection.application_name).toBe('mirune-x');
    await close();
  });
});
