import { describe, expect, it } from 'vitest';
import { YouTubeDispatchAuthorization, assertYouTubeTransportHealthy, failYouTubeTransport, type YouTubeAdmissionReceipt } from './admission';

function fixture(extra: Partial<YouTubeAdmissionReceipt> = {}) {
  let time = 0;
  let wall = 0;
  const receipt: YouTubeAdmissionReceipt = { bucket: 'ordinary', keySuffix: 'key123', attempts: 1,
    legacy: false, serverNowMs: Date.parse('2026-09-22T06:59:59Z'),
    expiresAtMs: Date.parse('2026-09-22T07:00:00Z'), day: '2026-09-21',
    chargedDays: ['2026-09-21', '2026-09-22'], ...extra };
  return { permit: new YouTubeDispatchAuthorization(receipt, { monotonic: 0, wall: 0 },
    { monotonic: () => time, wall: () => wall }), advance(ms: number) { time += ms; wall += ms; },
    suspend(ms: number) { wall += ms; } };
}
describe('committed YouTube dispatch authority', () => {
  it('cannot carry a previously admitted request across Pacific midnight', () => {
    const f = fixture(); f.advance(1_001);
    expect(() => f.permit.consume('ordinary', 'key123')).toThrow('expired permit');
  });
  it('consumes exactly the authorized attempts and binds the dispatched key/bucket', () => {
    const f = fixture({ attempts: 2 });
    expect(() => f.permit.consume('search', 'key123')).toThrow('mismatched');
    expect(() => f.permit.consume('ordinary', 'key456')).toThrow('mismatched');
    expect(f.permit.consume('ordinary', 'key123')).toEqual({ legacy: false });
    f.permit.consume('ordinary', 'key123');
    expect(() => f.permit.consume('ordinary', 'key123')).toThrow('spent');
  });
  it('includes admission transit and rejects suspension/clock uncertainty', () => {
    const f = fixture(); f.advance(960);
    expect(() => f.permit.consume('ordinary', 'key123')).toThrow('expired');
    const suspended = fixture(); suspended.suspend(60_000);
    expect(() => suspended.permit.consume('ordinary', 'key123')).toThrow('clock discontinuity');
  });
  it('latches clock uncertainty until the caller process is reconciled',()=>{
    const source={wall:()=>0,monotonic:()=>0};
    expect(()=>failYouTubeTransport('clock discontinuity',source)).toThrow('clock discontinuity');
    expect(()=>assertYouTubeTransportHealthy(source)).toThrow('requires reconciliation');
    try { assertYouTubeTransportHealthy(source); } catch (error) {
      expect(error).toMatchObject({code:'transport_unhealthy'});
    }
  });
  it('rejects unknown and uncharged strict receipts', () => {
    expect(() => fixture({ chargedDays: [] })).toThrow('invalid receipt');
    expect(() => fixture({ expiresAtMs: Infinity })).toThrow('invalid receipt');
    expect(() => fixture({ attempts: 3 })).toThrow('invalid receipt');
  });
});
