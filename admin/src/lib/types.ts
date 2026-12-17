export type Side = 'bride' | 'groom' | 'both';
export type Status = 'attending' | 'declined';
export type QuestionType = 'short_text' | 'long_text' | 'single_select' | 'multi_select' | 'yes_no' | 'number' | 'date';
export type QuestionScope = 'party' | 'guest' | 'guest_event';
export type GuestStatus = 'responded' | 'partial' | 'pending' | 'not_invited';

export interface EventRow {
  id: string; slug: string; name: string; starts_at: string; ends_at: string | null;
  venue: string | null; address: string | null; attire: string | null; description: string | null;
  image_url: string | null; sort_order: number; is_active: boolean;
}

export interface QuestionRow {
  id: string; label: string; help_text: string | null; type: QuestionType; options: unknown;
  required: boolean; scope: QuestionScope; event_id: string | null;
  show_if: { attending?: 'any' | 'none'; attending_event?: string } | null;
  sort_order: number; is_active: boolean; created_at?: string;
}

export interface Invitation { id: string; event_id: string; status: Status | null; source: string | null; responded_at: string | null }

export interface GuestRow {
  id: string; first_name: string | null; last_name: string | null; email: string | null; phone: string | null;
  is_child: boolean; is_plus_one: boolean; plus_one_allowed: boolean; plus_one_of: string | null;
  sort_order: number; external_key: string | null; invitations: Invitation[];
}

export interface Answer { question_id: string; guest_id: string | null; event_id: string | null; value: unknown }

export interface PartyRow {
  id: string; label: string; side: Side; tags: string[]; notes: string | null; confirmation_email: string | null;
  external_key: string | null; created_at: string; updated_at: string; last_activity: string | null;
  guests: GuestRow[]; answers: Answer[];
}

export interface GuestList { events: EventRow[]; questions: QuestionRow[]; parties: PartyRow[] }

export interface Settings {
  couple_names: string; rsvp_deadline: string | null; rsvp_open: boolean; timezone: string;
  contact_email: string | null; reply_to_email: string | null; rsvp_page_url: string | null;
  confirmation_email_enabled: boolean; confirmation_subject: string; confirmation_intro: string | null;
  daily_email_reserve: number; email_from: string | null; daily_email_limit: number;
  whatsapp_message: string;
}

export interface EmailUsage {
  used_today: number; daily_limit: number; reserve: number; queued_confirmation: number; queued_bulk: number;
  failed: number; resets_at: string;
}

export interface Campaign {
  id: string; name: string; subject: string; created_by: string | null; created_at: string; total: number;
  queued: number; sending: number; sent: number; failed: number; audience_filter: Record<string, string>;
}

export interface OutboxRow {
  id: string; campaign_id: string | null; kind: 'confirmation' | 'bulk'; to_email: string; to_name: string | null;
  subject: string | null; status: 'queued' | 'sending' | 'sent' | 'failed'; attempts: number; last_error: string | null;
  created_at: string; sent_at: string | null;
}

export interface Dashboard {
  generated_at: string;
  settings: { deadline: string | null; rsvp_open: boolean; timezone: string; couple_names: string };
  guests: { invited: number; responded: number; partial: number; pending: number; attending: number;
            attending_adults: number; attending_kids: number; declined_all: number };
  parties: { invited: number; responded: number; partial: number; pending: number };
  events: { id: string; name: string; slug: string; starts_at: string; invited: number; attending: number;
            declined: number; pending: number; attending_adults: number; attending_kids: number }[];
  by_side: { side: Side; invited: number; responded: number; not_responded: number; attending: number }[];
  by_tag: { tag: string; invited: number; responded: number; not_responded: number; attending: number }[];
  answers: { question_id: string; label: string; type: QuestionType; event_id: string | null; event_name: string | null;
             counts: Record<string, number> }[];
  trend: { day: string; new_parties: number; activity: number }[];
  recent: { id: number; action: string; actor: string | null; detail: Record<string, unknown>; created_at: string;
            party_id: string | null; party_label: string | null }[];
}

export interface ImportResult {
  applied: boolean; rows: number; parties_created: number; parties_updated: number; guests_created: number;
  guests_updated: number; plus_ones_created: number; invitations_added: number; invitations_removed: number;
  errors: { row: number; message: string }[]; warnings: { row: number; message: string }[];
}
