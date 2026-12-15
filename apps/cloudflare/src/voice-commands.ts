/**
 * CORE CF-19 — deterministic Polish voice commands.
 *
 * One parser for spoken commands, used by the server (tests,
 * future telephony bridge) and mirrored in the PWA for instant
 * UI actions. Pure and deterministic: the same transcript always
 * yields the same intent. A leading wake word ("core", "hej
 * core") is stripped, so "CORE, zadzwoń do mamy" is a command.
 *
 * Honesty: the call intent only REPORTS the intent — placing a
 * call is the CF-14 SIP bridge's job; without it the caller
 * answers that calls are not wired yet. Nothing here dials.
 */

export type VoiceCommand =
  | { intent: 'call'; target: string; kind: 'phone' | 'name' }
  | { intent: 'show_view'; view: 'chat' | 'mission' | 'approvals' | 'integrations' | 'memory' | 'dreams' | 'settings' | 'admin' }
  | { intent: 'balance' }
  | { intent: 'approvals' }
  | { intent: 'learn_status' }
  | { intent: 'none' };

const VIEW_WORDS: Record<string, VoiceCommand & { intent: 'show_view' }> = {
  misje: { intent: 'show_view', view: 'mission' },
  'misję': { intent: 'show_view', view: 'mission' },
  'kontrolę misji': { intent: 'show_view', view: 'mission' },
  zatwierdzenia: { intent: 'show_view', view: 'approvals' },
  akceptacje: { intent: 'show_view', view: 'approvals' },
  panel: { intent: 'show_view', view: 'admin' },
  'panel admina': { intent: 'show_view', view: 'admin' },
  'pamięć': { intent: 'show_view', view: 'memory' },
  pamiec: { intent: 'show_view', view: 'memory' },
  integracje: { intent: 'show_view', view: 'integrations' },
  numery: { intent: 'show_view', view: 'settings' },
  ustawienia: { intent: 'show_view', view: 'settings' },
  sny: { intent: 'show_view', view: 'dreams' },
  czat: { intent: 'show_view', view: 'chat' },
  rozmowe: { intent: 'show_view', view: 'chat' },
  'rozmowę': { intent: 'show_view', view: 'chat' },
};

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.,!?;:„"""]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseVoiceCommand(rawText: string): VoiceCommand {
  let text = normalize(rawText);
  // Wake word: "core …" / "hej core …" / "ok core …"
  text = text.replace(/^(hej\s+|ok\s+|okej\s+)?core[\s,]+/, '');
  if (!text) return { intent: 'none' };

  // Call: "zadzwoń do X" / "zadzwon do X" / "połącz z X" / "polacz mnie z X"
  const call = text.match(/^(?:zadzwoń|zadzwon|połącz|polacz)(?:\s+się)?(?:\s+mnie)?\s+(?:do|z|ze)\s+(.+)$/);
  if (call) {
    const target = (call[1] ?? '').trim();
    if (target) {
      const digits = target.replace(/[\s-]/g, '');
      return { intent: 'call', target, kind: /^\+?\d{6,}$/.test(digits) ? 'phone' : 'name' };
    }
  }

  if (/^(pokaż|pokaz|otwórz|otworz|przejdź do|przejdz do)\s+(.+)$/.test(text)) {
    const what = text.replace(/^(pokaż|pokaz|otwórz|otworz|przejdź do|przejdz do)\s+/, '').trim();
    const view = VIEW_WORDS[what];
    if (view) return view;
  }

  if (/^ile (mam|zostało|zostalo|jest)\s+(minut|agentów|agentow)/.test(text) || text === 'ile mam minut' || text === 'jaki jest mój limit' || text === 'jaki jest moj limit') {
    return { intent: 'balance' };
  }
  if (/co czeka na (akceptację|akceptacje)/.test(text) || text === 'pokaż zatwierdzenia' || /^jakie są oczekujące/.test(text)) {
    return { intent: 'approvals' };
  }
  if (/czego się nauczyłeś/.test(text) || /czego sie nauczyles/.test(text) || /^co nowego się nauczyłeś/.test(text) || /jak (ci|tobie) idzie uczenie/.test(text)) {
    return { intent: 'learn_status' };
  }
  return { intent: 'none' };
}
