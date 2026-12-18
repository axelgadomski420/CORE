import { describe, expect, it } from 'vitest';
import {
  TYPED_SPEECH_BACKCHANNELS,
  TYPED_SPEECH_REPAIRS,
  applySpokenGuards,
  buildTypedSpeechSsml,
  intToWordsPl,
  isProtectedSentence,
  verbalizeNumbersPl,
} from '../src/typed-speech.js';

/**
 * Warstwa C trybu „Piszesz — system mówi" — reguły deterministyczne:
 * werbalizacja liczb po polsku oraz TWARDE dawkowanie dysfluencji
 * (research TTS-REALIZM-I-JEZYK sekcja 5): maks. jedna dysfluencja
 * na wypowiedź i zero w zdaniach chronionych (liczby, daty, godziny,
 * kwoty, decyzje). Testy czyste — bez sieci, bez D1, bez modeli.
 */

describe('intToWordsPl', () => {
  it('podstawowe i złożone liczebniki', () => {
    expect(intToWordsPl(0)).toBe('zero');
    expect(intToWordsPl(5)).toBe('pięć');
    expect(intToWordsPl(21)).toBe('dwadzieścia jeden');
    expect(intToWordsPl(115)).toBe('sto piętnaście');
    expect(intToWordsPl(250)).toBe('dwieście pięćdziesiąt');
    expect(intToWordsPl(999)).toBe('dziewięćset dziewięćdziesiąt dziewięć');
  });
  it('tysiące, miliony i odmiana paucalna', () => {
    expect(intToWordsPl(1000)).toBe('tysiąc');
    expect(intToWordsPl(2500)).toBe('dwa tysiące pięćset');
    expect(intToWordsPl(12000)).toBe('dwanaście tysięcy');
    expect(intToWordsPl(100000)).toBe('sto tysięcy');
    expect(intToWordsPl(1000000)).toBe('jeden milion');
    expect(intToWordsPl(2000000)).toBe('dwa miliony');
    expect(intToWordsPl(5000000)).toBe('pięć milionów');
    expect(intToWordsPl(1250000)).toBe('jeden milion dwieście pięćdziesiąt tysięcy');
    expect(intToWordsPl(2026)).toBe('dwa tysiące dwadzieścia sześć');
  });
});

describe('verbalizeNumbersPl', () => {
  it('kwoty całkowite i z groszami', () => {
    expect(verbalizeNumbersPl('Koszt to 120 zł.')).toBe('Koszt to sto dwadzieścia złotych.');
    expect(verbalizeNumbersPl('Cena 49,99 zł brutto.')).toBe('Cena czterdzieści dziewięć złotych i dziewięćdziesiąt dziewięć groszy brutto.');
    expect(verbalizeNumbersPl('Kwota 1 250 000 zł.')).toBe('Kwota jeden milion dwieście pięćdziesiąt tysięcy złotych.');
    expect(verbalizeNumbersPl('Rata 20,00 €.')).toBe('Rata dwadzieścia euro.');
    expect(verbalizeNumbersPl('Zaliczka 1 zł i opłata 2 zł.')).toBe('Zaliczka jeden złoty i opłata dwa złote.');
  });
  it('daty w formatach ISO i kropkowym', () => {
    expect(verbalizeNumbersPl('Termin: 2026-12-18.')).toBe('Termin: osiemnastego grudnia dwa tysiące dwadzieścia sześć.');
    expect(verbalizeNumbersPl('Spotkanie 18.12.2026 o 10:30.')).toBe('Spotkanie osiemnastego grudnia dwa tysiące dwadzieścia sześć o dziesiąta trzydzieści.');
    expect(verbalizeNumbersPl('Data 1.01.2027.')).toBe('Data pierwszego stycznia dwa tysiące dwadzieścia siedem.');
  });
  it('godziny', () => {
    expect(verbalizeNumbersPl('Zaczynamy o 9:00.')).toBe('Zaczynamy o dziewiąta.');
    expect(verbalizeNumbersPl('Telefon o 23:05.')).toBe('Telefon o dwudziesta trzecia pięć.');
  });
  it('procenty i liczby dziesiętne', () => {
    expect(verbalizeNumbersPl('Zniżka 50%.')).toBe('Zniżka pięćdziesiąt procentów.');
    expect(verbalizeNumbersPl('Tylko 1% i potem 3%.')).toBe('Tylko jeden procent i potem trzy procenty.');
    expect(verbalizeNumbersPl('Wynik 12,5%.')).toBe('Wynik dwanaście przecinek pięć procenta.');
    expect(verbalizeNumbersPl('Pi to 3,14.')).toBe('Pi to trzy przecinek jeden cztery.');
  });
  it('telefon cyfra po cyfrze i minus', () => {
    expect(verbalizeNumbersPl('Numer 502 962 367.')).toBe('Numer pięć zero dwa, dziewięć sześć dwa, trzy sześć siedem.');
    expect(verbalizeNumbersPl('Na zewnątrz -5 stopni.')).toBe('Na zewnątrz minus pięć stopni.');
  });
  it('tekst bez liczb zostaje nietknięty', () => {
    expect(verbalizeNumbersPl('Jasne, nie ma sprawy.')).toBe('Jasne, nie ma sprawy.');
  });
});

describe('isProtectedSentence', () => {
  it('chroni liczby, daty, kwoty i decyzje', () => {
    expect(isProtectedSentence('Zapłacę dwieście pięćdziesiąt złotych jutro.')).toBe(true);
    expect(isProtectedSentence('Spotkamy się osiemnastego grudnia.')).toBe(true);
    expect(isProtectedSentence('Zaczynamy o dziesiątej trzydzieści.')).toBe(true);
    expect(isProtectedSentence('Kwota to 250.')).toBe(true);
    expect(isProtectedSentence('Potwierdzam odbiór dokumentów.')).toBe(true);
    expect(isProtectedSentence('Zniżka wynosi pięćdziesiąt procentów.')).toBe(true);
  });
  it('nie chroni zwykłych zdań rozmowy', () => {
    expect(isProtectedSentence('Jasne, nie ma sprawy.')).toBe(false);
    expect(isProtectedSentence('To zależy od pogody i nastroju szefa kuchni.')).toBe(false);
  });
});

describe('applySpokenGuards — twarde reguły dysfluencji', () => {
  it('usuwa dysfluencję ze zdania z kwotą i decyzją', () => {
    const r = applySpokenGuards('Yyy, zapłacę dwieście złotych jutro.');
    expect(r.text.toLowerCase()).not.toContain('yyy');
    expect(r.fillersKept).toBe(0);
    expect(r.fillersRemoved).toBeGreaterThanOrEqual(1);
    expect(r.protectedSentences).toBe(1);
  });
  it('usuwa dysfluencję ze zdania z decyzją', () => {
    const r = applySpokenGuards('Yyy, potwierdzam odbiór dokumentów.');
    expect(r.text).toBe('Potwierdzam odbiór dokumentów.');
    expect(r.fillersKept).toBe(0);
  });
  it('usuwa fałszywy start ze zdania chronionego (data)', () => {
    const r = applySpokenGuards('No więc, spotkamy się osiemnastego grudnia w biurze.');
    expect(r.text).toBe('Spotkamy się osiemnastego grudnia w biurze.');
    expect(r.disfluencyInserted).toBe(false);
  });
  it('zostawia co najwyżej jedną dysfluencję w całej wypowiedzi', () => {
    const r = applySpokenGuards('Yyy, to zależy od wielu rzeczy. Eee, chyba jakoś to ogarniemy wspólnie.');
    expect(r.fillersKept).toBe(1);
    expect(r.fillersRemoved).toBe(1);
    const fillers = (r.text.toLowerCase().match(/yyy|eee/g) ?? []).length;
    expect(fillers).toBe(1);
  });
  it('wstawia jedną łagodną dysfluencję, gdy model nie dał żadnej, a zdanie jest bezpieczne', () => {
    const r = applySpokenGuards('To zależy od terminu i od tego, kiedy przyjdą dokumenty.');
    expect(r.disfluencyInserted).toBe(true);
    expect(r.text.startsWith('No, to zależy')).toBe(true);
    expect(r.fillersKept).toBe(1);
  });
  it('nie wstawia dysfluencji, gdy wszystkie zdania są chronione', () => {
    const r = applySpokenGuards('Zapłacę dwieście złotych osiemnastego grudnia.');
    expect(r.disfluencyInserted).toBe(false);
    expect(r.fillersKept).toBe(0);
    expect(r.text).toBe('Zapłacę dwieście złotych osiemnastego grudnia.');
  });
  it('krótkie zdanie bez ochrony nie dostaje wymuszonej dysfluencji', () => {
    const r = applySpokenGuards('Jasne.');
    expect(r.disfluencyInserted).toBe(false);
    expect(r.text).toBe('Jasne.');
  });
});

describe('buildTypedSpeechSsml', () => {
  it('niesie pauzy między zdaniami i escapuje XML', () => {
    const ssml = buildTypedSpeechSsml('Dzień dobry. Słucham uważnie & notuję.');
    expect(ssml.startsWith('<speak>')).toBe(true);
    expect(ssml).toContain('<break time="350ms"/>');
    expect(ssml).toContain('&amp;');
  });
});

describe('zestawy fraz trybu pisanego', () => {
  it('backchannele są krótkimi reakcjami', () => {
    expect(TYPED_SPEECH_BACKCHANNELS.length).toBeGreaterThanOrEqual(4);
    expect(TYPED_SPEECH_BACKCHANNELS).toContain('Mhm.');
    expect(TYPED_SPEECH_BACKCHANNELS).toContain('Rozumiem.');
  });
  it('frazy naprawcze zawierają repertuar z projektu', () => {
    const texts = TYPED_SPEECH_REPAIRS.map((r) => r.text);
    expect(texts).toContain('Przerwało — powtórzysz?');
    expect(texts).toContain('Daj mi chwilę, sprawdzę.');
    expect(texts).toContain('Jasne, już odpowiadam.');
  });
});
