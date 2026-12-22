// Shapes returned by the public RPCs (see supabase/migrations/*_public_rpc.sql).

export type Status = 'attending' | 'declined';
export type QuestionType =
  | 'short_text' | 'long_text' | 'single_select' | 'multi_select' | 'yes_no' | 'number' | 'date';
export type QuestionScope = 'party' | 'guest' | 'guest_event';
export type AnswerValue = string | number | boolean | string[] | null;

export interface PublicSettings {
  couple_names: string;
  deadline: string | null;
  timezone: string;
  rsvp_open: boolean;
}

export interface SearchMatch {
  party_id: string;
  party_label: string;
  first_name: string;
  last_initial: string;
}

export interface Guest {
  id: string;
  first_name: string | null;
  last_name: string | null;
  is_child: boolean;
  is_plus_one: boolean;
  plus_one_of: string | null;
  needs_name: boolean;
}

export interface RsvpEvent {
  id: string;
  slug: string;
  name: string;
  starts_at: string;
  ends_at: string | null;
  venue: string | null;
  address: string | null;
  attire: string | null;
  description: string | null;
  image_url: string | null;
  guest_ids: string[];
}

export interface ShowIf {
  attending?: 'any' | 'none';
  attending_event?: string;
}

export interface Question {
  id: string;
  label: string;
  help_text: string | null;
  type: QuestionType;
  options: unknown;
  required: boolean;
  scope: QuestionScope;
  event_id: string | null;
  show_if: ShowIf | null;
}

export interface PartyData {
  /** guests_allowed: how many guests the family may bring in total (0 = only the plus-ones already on the list). */
  party: { id: string; label: string; has_phone?: boolean; phone_hint?: string | null; guests_allowed?: number };
  guests: Guest[];
  events: RsvpEvent[];
  responses: { guest_id: string; event_id: string; status: Status }[];
  questions: Question[];
  answers: { question_id: string; guest_id: string | null; event_id: string | null; value: AnswerValue }[];
  settings: PublicSettings;
}

export interface SubmitResult {
  ok: boolean;
  is_update: boolean;
  attending: number;
  phone_hint?: string | null;
}
