/**
 * Whether a duty title may be spoken. Production installs nothing: an unjudged title
 * is silence, and the next sweep can ask again. Tests install a stubbed judge.
 * There is no keyword list here.
 */
export type DutyKidVerdict = 'kid' | 'adult' | 'unsure' | 'unjudged';

type DutyKidScope = (title: string) => DutyKidVerdict;

let installed: DutyKidScope | null = null;

export function installDutyKidScope(scope: DutyKidScope): void {
  installed = scope;
}

export function resetDutyKidScope(): void {
  installed = null;
}

export function dutyKidVerdict(title: string): DutyKidVerdict {
  const trimmed = title.trim();
  if (!trimmed) return 'unjudged';
  return installed?.(trimmed) ?? 'unjudged';
}
