import { BLUEPRINTS, LOW_PROFILE_MAX_HEIGHT, ROOFLINE_MAX_SPREAD, type BlueprintId } from '@neonfall/core/engine/architect';
import { translate, type MessageKey } from '../i18n';
import { formatScore } from './format';

const LABELS: Record<BlueprintId, { name: MessageKey; requirement: MessageKey; hint: MessageKey; rule: MessageKey }> = {
  foundation: {
    name: 'Foundation', requirement: 'Clear {{total}} lines in total.',
    hint: 'Clear {{total}} lines',
    rule: 'Any clear size contributes.',
  },
  tower: {
    name: 'Tower', requirement: 'Clear four lines at once.',
    hint: 'Clear 4 at once',
    rule: 'A single placement must clear exactly four lines.',
  },
  precision: {
    name: 'Precision', requirement: 'Clear exactly one line at a time, {{total}} times.',
    hint: 'Clear 1 line ×{{total}}',
    rule: 'Clearing more lines at once, or none, does not count but keeps your progress.',
  },
  twist: {
    name: 'Twist', requirement: 'Clear lines by rotating a T piece into a tight slot (full T-spin).',
    hint: 'T-spin line clear',
    rule: 'The T must be wedged in by its last rotation. Mini T-spins and spins that clear nothing do not count.',
  },
  reinforcement: {
    name: 'Reinforcement', requirement: 'Clear 2 or more lines at once, {{total}} times.',
    hint: 'Clear 2+ at once',
    rule: 'Each qualifying clear counts once; other placements keep your progress.',
  },
  roofline: {
    name: 'Roofline', requirement: 'Flatten the top: every column within {{spread}} cells of the others.',
    hint: 'Flat top, gap ≤{{spread}}',
    rule: 'Checked after lines clear. Empty columns count as height zero; holes underneath are fine.',
  },
  rhythm: {
    name: 'Rhythm', requirement: 'Clear at least one line with {{total}} pieces in a row.',
    hint: '{{total}} clears in a row',
    rule: 'A piece that clears nothing resets the streak.',
  },
  momentum: {
    name: 'Momentum', requirement: 'Clear 4 lines at once or clear with a T-spin, {{total}} times in a row.',
    hint: '4-line/T-spin ×{{total}}',
    rule: 'Mini T-spins count. Pieces that clear nothing keep the streak; any other line clear resets it.',
  },
  lowProfile: {
    name: 'Low Profile', requirement: 'Keep the stack {{height}} rows tall or lower for {{total}} pieces in a row.',
    hint: 'Stay ≤{{height}} rows ×{{total}}',
    rule: 'A piece that leaves the stack taller resets the streak. Measured after lines clear, including hidden rows.',
  },
  cleanSlate: {
    name: 'Clean Slate', requirement: 'Clear lines to empty the whole board.',
    hint: 'Empty the board',
    rule: 'Every locked cell, including hidden rows, must be gone after a line clear. An empty opening is not enough.',
  },
};

export function blueprintName(id: BlueprintId): string {
  return translate(LABELS[id].name);
}

function requirementText(id: BlueprintId, key: 'requirement' | 'hint'): string {
  return translate(LABELS[id][key], {
    total: formatScore(BLUEPRINTS[id].target),
    spread: formatScore(ROOFLINE_MAX_SPREAD),
    height: formatScore(LOW_PROFILE_MAX_HEIGHT),
  });
}

export function blueprintRequirement(id: BlueprintId): string {
  return requirementText(id, 'requirement');
}

export function blueprintHint(id: BlueprintId): string {
  return requirementText(id, 'hint');
}

export function blueprintRule(id: BlueprintId): string {
  return translate(LABELS[id].rule);
}
