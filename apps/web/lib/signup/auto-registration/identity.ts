import { z } from 'zod';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const mailbox = z
  .string()
  .trim()
  .regex(/^[^\s@]+@[^\s@]+$/)
  .max(120);

export const dryRunIdentitySchema = z
  .object({
    parent: z
      .object({
        firstName: z.string().trim().min(1).max(80),
        lastName: z.string().trim().min(1).max(80),
        email: mailbox,
        phone: z.string().trim().min(1).max(40),
        dateOfBirth: date,
        gender: z.string().trim().min(1).max(40).optional(),
      })
      .strict(),
    child: z
      .object({
        firstName: z.string().trim().min(1).max(80),
        lastName: z.string().trim().min(1).max(80),
        dateOfBirth: date,
        gender: z.string().trim().min(1).max(40),
        grade: z.string().trim().min(1).max(40).optional(),
      })
      .strict(),
    address: z
      .object({
        street: z.string().trim().min(1).max(120),
        city: z.string().trim().min(1).max(80),
        region: z.string().trim().min(1).max(80),
        postalCode: z.string().trim().min(1).max(20),
        country: z.enum(['US', 'CA']),
      })
      .strict(),
    account: z
      .object({
        email: mailbox,
        password: z.string().min(1).max(80),
        username: z.string().trim().min(1).max(80).optional(),
      })
      .strict(),
    waivers: z
      .object({
        liability: z.boolean(),
        photoRelease: z.boolean(),
        terms: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type DryRunIdentity = z.infer<typeof dryRunIdentitySchema>;

export type FieldKind = 'text' | 'select' | 'date' | 'radio' | 'checkbox';

export interface IdentityField {
  kind: FieldKind;
  name: string;
  value: string;
}

export function parseDryRunIdentity(raw: unknown): DryRunIdentity | null {
  const parsed = dryRunIdentitySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Every value the dry run may type. A card number is not a field. */
export function identityFields(identity: DryRunIdentity): IdentityField[] {
  const yes = (on: boolean) => (on ? 'yes' : 'no');
  const fields: IdentityField[] = [
    { kind: 'text', name: 'parent_first_name', value: identity.parent.firstName },
    { kind: 'text', name: 'parent_last_name', value: identity.parent.lastName },
    { kind: 'text', name: 'parent_email', value: identity.parent.email },
    { kind: 'text', name: 'parent_phone', value: identity.parent.phone },
    { kind: 'date', name: 'parent_date_of_birth', value: identity.parent.dateOfBirth },
    { kind: 'text', name: 'child_first_name', value: identity.child.firstName },
    { kind: 'text', name: 'child_last_name', value: identity.child.lastName },
    { kind: 'date', name: 'child_date_of_birth', value: identity.child.dateOfBirth },
    { kind: 'radio', name: 'child_gender', value: identity.child.gender },
    { kind: 'text', name: 'street', value: identity.address.street },
    { kind: 'text', name: 'city', value: identity.address.city },
    { kind: 'select', name: 'region', value: identity.address.region },
    { kind: 'text', name: 'postal_code', value: identity.address.postalCode },
    { kind: 'select', name: 'country', value: identity.address.country },
    { kind: 'text', name: 'account_email', value: identity.account.email },
    { kind: 'text', name: 'account_password', value: identity.account.password },
    { kind: 'checkbox', name: 'waiver_liability', value: yes(identity.waivers.liability) },
    { kind: 'checkbox', name: 'waiver_photo_release', value: yes(identity.waivers.photoRelease) },
    { kind: 'checkbox', name: 'waiver_terms', value: yes(identity.waivers.terms) },
  ];
  if (identity.child.grade) {
    fields.push({ kind: 'select', name: 'child_grade', value: identity.child.grade });
  }
  return fields;
}
