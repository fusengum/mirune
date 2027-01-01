import { describe, expect, it } from 'vitest';
import { maintenanceCron } from './retention';

describe('maintenanceCron', () => {
  it('維持の時刻（HH:MM）を、毎日その時刻のcronにする', () => {
    expect(maintenanceCron('04:00')).toBe('0 4 * * *');
    expect(maintenanceCron('04:30')).toBe('30 4 * * *');
    expect(maintenanceCron('23:05')).toBe('5 23 * * *');
    expect(maintenanceCron('00:00')).toBe('0 0 * * *');
  });
});
