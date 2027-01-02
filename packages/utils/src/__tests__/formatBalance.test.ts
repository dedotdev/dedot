import { describe, it, expect } from 'vitest';
import { DedotError } from '../error.js';
import { formatBalance } from '../formatBalance.js';

describe('formatBalance', () => {
  it('should work probably (withAll = true)', () => {
    expect(formatBalance(1e12, { decimals: 12, symbol: 'AZERO', withAll: true })).toEqual('1.00 AZERO');
    expect(formatBalance(1e12, { decimals: 13, symbol: 'AZERO', withAll: true })).toEqual('0.10 AZERO');
    expect(formatBalance(12_023_172_837_123, { decimals: 12, withAll: true })).toEqual('12.023172837123');
    expect(formatBalance('1', { decimals: 12, withAll: true })).toEqual('0.000000000001');
    expect(formatBalance(1e12, { decimals: 13, withAll: true })).toEqual('0.10');
    expect(formatBalance(-10000, { decimals: 4, withAll: true })).toEqual('-1.00');
    expect(formatBalance('-10200', { decimals: 4, withAll: true })).toEqual('-1.02');
    expect(formatBalance(-1e12, { decimals: 12, symbol: 'AZERO', withAll: true })).toEqual('-1.00 AZERO');
    expect(formatBalance(12_172_837, { decimals: 1, withAll: true })).toEqual('1,217,283.70');
  });

  it('should work probably (withAll = false)', () => {
    expect(formatBalance(1e12, { decimals: 12, symbol: 'AZERO' })).toEqual('1.00 AZERO');
    expect(formatBalance(1e12, { decimals: 13, symbol: 'AZERO' })).toEqual('0.10 AZERO');
    expect(formatBalance(12_023_172_837_123, { decimals: 12 })).toEqual('12.0231');
    expect(formatBalance('1', { decimals: 12 })).toEqual('0.00');
    expect(formatBalance(1e12, { decimals: 13 })).toEqual('0.10');
    expect(formatBalance(-10000, { decimals: 4 })).toEqual('-1.00');
    expect(formatBalance('-10200', { decimals: 4 })).toEqual('-1.02');
    expect(formatBalance(-1e12, { decimals: 12, symbol: 'AZERO' })).toEqual('-1.00 AZERO');
  });

  it('should work probably with locale', () => {
    expect(formatBalance(12_172_837, { decimals: 1, locale: 'en' })).toEqual('1,217,283.70');
    expect(formatBalance(12_172_837, { decimals: 1, locale: 'sl' })).toEqual('1.217.283,70');
    expect(formatBalance(12_172_837, { decimals: 1, locale: 'sl-si' })).toEqual('1.217.283,70');
    expect(formatBalance(12_172_837, { decimals: 1, locale: 'it-it' })).toEqual('1.217.283,70');
    expect(formatBalance(12_172_837, { decimals: 1, locale: 'ja-jp' })).toEqual('1,217,283.70');
  });

  it('should keep all digits of large balances', () => {
    expect(formatBalance(1_999_999_999_999_999_999n, { decimals: 18, withAll: true })).toEqual('1.999999999999999999');
    expect(formatBalance(12_345_678_901_234_567_890n, { decimals: 10, withAll: true })).toEqual(
      '1,234,567,890.123456789',
    );
    expect(formatBalance('123456789012345678901234', { decimals: 18, withAll: true })).toEqual(
      '123,456.789012345678901234',
    );
    expect(formatBalance(99_999_999_999_999_999_999n, { decimals: 4 })).toEqual('9,999,999,999,999,999.9999');
    expect(formatBalance(-9_007_199_254_740_993n, { decimals: 0 })).toEqual('-9,007,199,254,740,993.00');
  });

  it('should localize the decimals', () => {
    expect(formatBalance(1_234_567_890n, { decimals: 5, locale: 'ar-EG', withAll: true })).toEqual('١٢٬٣٤٥٫٦٧٨٩');
  });

  it('should throw error if input has bad chars', () => {
    expect(() => formatBalance('1.000000000001', { decimals: 12 })).toThrow(
      new DedotError('Invalid value: 1.000000000001 at position 1, bigint was expected'),
    );
    expect(() => formatBalance('1,2', { decimals: 12, symbol: 'AZERO' })).toThrow(
      new DedotError('Invalid value: 1,2 at position 1, bigint was expected'),
    );
  });

  it('should throw error if decimals is invalid', () => {
    expect(() => formatBalance('1', { decimals: 12.2, symbol: 'AZERO' })).toThrow(
      new DedotError('Invalid decimals: 12.2, an positive integer is expected'),
    );
    expect(() => formatBalance('1', { decimals: -12, symbol: 'AZERO' })).toThrow(
      new DedotError('Invalid decimals: -12, an positive integer is expected'),
    );
  });
});
