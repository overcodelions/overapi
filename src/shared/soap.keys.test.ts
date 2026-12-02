import { describe, expect, it } from 'vitest';
import { buildEnvelope } from './soap';
import { parseXml, xmlToJson } from './xml';

const soap = { operation: 'GetItem', namespace: 'urn:x', version: '1.1' as const };

describe('SOAP argument names', () => {
  it('refuses a nested key that would write markup', () => {
    expect(() => buildEnvelope(soap, { item: { 'a><Admin>true</Admin><b': 1 } })).toThrow(/can't be a SOAP element/);
    expect(() => buildEnvelope(soap, { 'x y': 1 })).toThrow(/can't be a SOAP element/);
    expect(() => buildEnvelope(soap, { item: { '@a"b': 1 } })).toThrow(/can't be a SOAP element/);
  });

  it('builds ordinary names, one prefix, attributes and text', () => {
    const { body } = buildEnvelope(soap, { item: { 'ns:id': 3, '@kind': 'a"b', '#text': '<t>', sub: { 'x.y-z': 1 } } });
    expect(body).toContain('<tns:item kind="a&quot;b">&lt;t&gt;<ns:id>3</ns:id><tns:sub><tns:x.y-z>1</tns:x.y-z></tns:sub></tns:item>');
  });
});

describe('xmlToJson keys', () => {
  it('keeps __proto__ and constructor as plain keys', () => {
    const j = xmlToJson(parseXml('<r><__proto__><polluted>1</polluted></__proto__><constructor>a</constructor><constructor>b</constructor></r>')) as Record<string, unknown>;
    expect(Object.getPrototypeOf(j)).toBe(Object.prototype);
    expect(Object.keys(j)).toEqual(['__proto__', 'constructor']);
    expect(j.constructor).toEqual(['a', 'b']);
    expect((j as any).polluted).toBeUndefined();
  });
});
