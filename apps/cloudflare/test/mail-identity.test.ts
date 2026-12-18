import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAIL_DOMAIN, mailDomainOf, localPartFromName, proposeMailAddress,
} from '../src/mail-identity.js';

/**
 * POCZTA-AXUI (2026-12-18): reguły adresu tożsamości @axui.pl —
 * port modułu ~/workspace/axui-identity (tamtejsze testy 14/14 pinują
 * tę samą semantykę na module Node; tu przypinamy wersję CORE/D1).
 */
describe('mail-identity: lokalna część adresu', () => {
  it('imię i nazwisko pisane łącznie, małe litery', () => {
    expect(localPartFromName('Jan Kowalski')).toBe('jankowalski');
    expect(localPartFromName('Anna Maria Kowalska')).toBe('annamariakowalska');
  });

  it('polskie znaki transliterowane (ł nie rozkłada się w NFD)', () => {
    expect(localPartFromName('Łukasz Żółwik')).toBe('lukaszzolwik');
    expect(localPartFromName('Zażółć Gęślą Jaźń')).toBe('zazolcgeslajazn');
  });

  it('separatory znikają: myślniki, apostrofy, kropki, wielokrotne spacje', () => {
    expect(localPartFromName('Anna Nowak-Kowalska')).toBe('annanowakkowalska');
    expect(localPartFromName("Jan O'Neil")).toBe('janoneil');
    expect(localPartFromName('  Jan   Kowalski ')).toBe('jankowalski');
  });

  it('nazwa podmiotu: cyfry i znaki spoza a–z odpadają, litery zostają', () => {
    expect(localPartFromName('Studio 24')).toBe('studio');
    expect(localPartFromName('GŁÓWNY URZĄD STATYSTYCZNY')).toBe('glownyurzadstatystyczny');
  });

  it('nazwa bez liter daje pustą lokalną część (wołający robi z tego błąd przydziału)', () => {
    expect(localPartFromName('123 !!!')).toBe('');
    expect(localPartFromName('')).toBe('');
  });
});

describe('mail-identity: domena i propozycja adresu', () => {
  it('domena domyślna axui.pl; MAIL_DOMAIN normalizowane', () => {
    expect(DEFAULT_MAIL_DOMAIN).toBe('axui.pl');
    expect(mailDomainOf({})).toBe('axui.pl');
    expect(mailDomainOf({ MAIL_DOMAIN: ' AXUI.PL. ' })).toBe('axui.pl');
    expect(mailDomainOf({ MAIL_DOMAIN: 'axui.com' })).toBe('axui.com');
  });

  it('wolny adres bazowy bez sufiksu', async () => {
    const adres = await proposeMailAddress('Jan Kowalski', 'axui.pl', async () => false);
    expect(adres).toBe('jankowalski@axui.pl');
  });

  it('kolizje dostają sufiks od 2, liczony od rejestru zajętych', async () => {
    const zajete = new Set(['jankowalski@axui.pl', 'jankowalski2@axui.pl']);
    const adres = await proposeMailAddress('Jan Kowalski', 'axui.pl', async (a) => zajete.has(a));
    expect(adres).toBe('jankowalski3@axui.pl');
  });

  it('nazwa bez liter = HttpError mail_address_unavailable (rollback rejestracji)', async () => {
    await expect(proposeMailAddress('123', 'axui.pl', async () => false))
      .rejects.toMatchObject({ status: 400, code: 'mail_address_unavailable' });
  });
});
