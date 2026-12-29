/**
 * What a registration can fill from the family. Null on a text field means
 * Hale has never been told. Medical and allergy use an empty string for
 * "none", which is known and is not asked again.
 */
export const MEMORY_FIELDS = [
  'child_first_name',
  'child_last_name',
  'child_dob',
  'parent_name',
  'parent_email',
  'parent_phone',
  'street_address',
  'emergency_contact',
  'medical_notes',
  'allergy_notes',
  'waiver',
] as const;

export type MemoryField = (typeof MEMORY_FIELDS)[number];

export interface EmergencyContact {
  name: string;
  phone: string;
  relationship: string;
}

export interface FamilyMemory {
  childFirstName: string | null;
  childLastName: string | null;
  childDob: string | null;
  parentName: string | null;
  parentEmail: string | null;
  parentPhone: string | null;
  streetAddress: string | null;
  emergencyContact: EmergencyContact | null;
  medicalNotes: string | null;
  allergyNotes: string | null;
  waiverAccepted: boolean | null;
  /** Answers to page fields that are not a family column. Keyed by field id. */
  pageAnswers?: Readonly<Record<string, string>>;
}

export function blankMemory(): FamilyMemory {
  return {
    childFirstName: null,
    childLastName: null,
    childDob: null,
    parentName: null,
    parentEmail: null,
    parentPhone: null,
    streetAddress: null,
    emergencyContact: null,
    medicalNotes: null,
    allergyNotes: null,
    waiverAccepted: null,
    pageAnswers: {},
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function filled(value: string | null | undefined): boolean {
  return Boolean(value?.trim());
}

/**
 * A plan yes that already accepted the waiver is the stored answer. A family
 * that already answered, including a decline, is left as it is.
 */
export function memoryWithPlanWaiver(
  memory: FamilyMemory,
  planWaiverAccepted: boolean | null | undefined,
): FamilyMemory {
  if (planWaiverAccepted !== true || memory.waiverAccepted !== null) return memory;
  return { ...memory, waiverAccepted: true };
}

export function isKnown(memory: FamilyMemory, field: MemoryField): boolean {
  switch (field) {
    case 'child_first_name':
      return filled(memory.childFirstName);
    case 'child_last_name':
      return filled(memory.childLastName);
    case 'child_dob':
      return Boolean(memory.childDob && DATE.test(memory.childDob));
    case 'parent_name':
      return filled(memory.parentName);
    case 'parent_email':
      return filled(memory.parentEmail);
    case 'parent_phone':
      return filled(memory.parentPhone);
    case 'street_address':
      return filled(memory.streetAddress);
    case 'emergency_contact': {
      const contact = memory.emergencyContact;
      return Boolean(
        contact && filled(contact.name) && filled(contact.phone) && filled(contact.relationship),
      );
    }
    case 'medical_notes':
      return memory.medicalNotes !== null;
    case 'allergy_notes':
      return memory.allergyNotes !== null;
    case 'waiver':
      return memory.waiverAccepted !== null;
    default:
      return false;
  }
}

/** The first required field Hale has never seen and has not already asked. */
export function nextAsk(
  memory: FamilyMemory,
  required: readonly MemoryField[],
  asked: readonly MemoryField[],
): MemoryField | null {
  for (const field of required) {
    if (!isKnown(memory, field) && !asked.includes(field)) return field;
  }
  return null;
}

export type MemoryUpdate =
  | { field: 'emergency_contact'; value: EmergencyContact }
  | { field: 'waiver'; value: boolean }
  | { field: Exclude<MemoryField, 'emergency_contact' | 'waiver'>; value: string };

export function remember(memory: FamilyMemory, update: MemoryUpdate): FamilyMemory {
  const next = { ...memory };
  switch (update.field) {
    case 'child_first_name':
      next.childFirstName = update.value.trim() || null;
      break;
    case 'child_last_name':
      next.childLastName = update.value.trim() || null;
      break;
    case 'child_dob':
      next.childDob = DATE.test(update.value.trim()) ? update.value.trim() : null;
      break;
    case 'parent_name':
      next.parentName = update.value.trim() || null;
      break;
    case 'parent_email':
      next.parentEmail = update.value.trim() || null;
      break;
    case 'parent_phone':
      next.parentPhone = update.value.trim() || null;
      break;
    case 'street_address':
      next.streetAddress = update.value.trim() || null;
      break;
    case 'medical_notes':
      next.medicalNotes = update.value;
      break;
    case 'allergy_notes':
      next.allergyNotes = update.value;
      break;
    case 'emergency_contact':
      next.emergencyContact = update.value;
      break;
    case 'waiver':
      next.waiverAccepted = update.value;
      break;
    default:
      break;
  }
  return next;
}

const ACCOUNT_HOLDER_FIELDS: readonly MemoryField[] = [
  'parent_name',
  'parent_email',
  'parent_phone',
  'street_address',
];

function jsonObjectAfter(html: string, key: string): Record<string, unknown> | null {
  const at = html.indexOf(key);
  if (at < 0) return null;
  const start = html.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(html.slice(start, i + 1)) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
          return parsed as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** ActiveNet SPA shells carry `configurations`, including `conf_customers_*_req`. */
export function activeNetConfigurations(html: string): Record<string, unknown> | null {
  if (!html.includes('__reduxInitialState') && !html.includes('conf_customers_')) return null;
  return jsonObjectAfter(html, 'configurations');
}

function requiredFlag(configurations: Record<string, unknown>, key: string): boolean {
  return configurations[key] === true;
}

function requiredFromActiveNet(
  configurations: Record<string, unknown>,
  streetRequired: boolean,
  savedLogin: boolean,
): MemoryField[] {
  // Child identity may still be asked when unknown: Hale cannot know in advance
  // whether the child is already listed on the account.
  const fields: MemoryField[] = ['child_first_name', 'child_last_name', 'child_dob'];
  if (!savedLogin) {
    fields.push('parent_name');
    if (requiredFlag(configurations, 'conf_customers_email_req')) fields.push('parent_email');
    if (
      requiredFlag(configurations, 'conf_customers_phone_req') ||
      requiredFlag(configurations, 'conf_customers_hphone_req')
    ) {
      fields.push('parent_phone');
    }
    if (streetRequired || requiredFlag(configurations, 'conf_customers_streetaddress_req')) {
      fields.push('street_address');
    }
  }
  if (requiredFlag(configurations, 'conf_customers_emergency1_req')) {
    fields.push('emergency_contact');
  }
  if (requiredFlag(configurations, 'conf_customers_medicalalert_req')) {
    fields.push('medical_notes');
  }
  return fields;
}

/**
 * Fields a registration page is asking for. Child and parent identity are
 * always on a signup form. The rest are included only when the page itself
 * shows them. This reads the page, not the parent's words.
 *
 * An ActiveNet shell is a script, not a form: config key names and the footer
 * are not fields. Those sites are read from `conf_customers_*_req`. A saved
 * login already holds the account-holder details, so those are not asked.
 */
export function requiredFromPage(
  html: string,
  streetRequired: boolean,
  options: { savedLogin?: boolean } = {},
): MemoryField[] {
  const configurations = activeNetConfigurations(html);
  if (configurations) {
    return requiredFromActiveNet(configurations, streetRequired, options.savedLogin === true);
  }
  const text = html.toLowerCase();
  const fields: MemoryField[] = [
    'child_first_name',
    'child_last_name',
    'child_dob',
    'parent_name',
    'parent_email',
  ];
  if (streetRequired || /street|address line/.test(text)) fields.push('street_address');
  if (/phone|mobile/.test(text)) fields.push('parent_phone');
  if (/emergency/.test(text)) fields.push('emergency_contact');
  if (/allerg/.test(text)) fields.push('allergy_notes');
  if (/medic/.test(text)) fields.push('medical_notes');
  if (/waiver|release of liability|terms and conditions/.test(text)) fields.push('waiver');
  if (options.savedLogin) {
    return fields.filter((field) => !ACCOUNT_HOLDER_FIELDS.includes(field));
  }
  return fields;
}
