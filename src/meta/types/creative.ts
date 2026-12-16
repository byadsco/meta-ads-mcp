export type CallToActionType =
  | "LEARN_MORE"
  | "SHOP_NOW"
  | "SIGN_UP"
  | "SUBSCRIBE"
  | "CONTACT_US"
  | "GET_OFFER"
  | "BOOK_TRAVEL"
  | "DOWNLOAD"
  | "APPLY_NOW"
  | "BUY_NOW"
  | "GET_QUOTE"
  | "ORDER_NOW"
  | "WATCH_MORE"
  | "SEND_MESSAGE"
  | "WHATSAPP_MESSAGE";

export interface AdCreative {
  id: string;
  name: string;
  account_id?: string;
  title?: string;
  body?: string;
  image_hash?: string;
  image_url?: string;
  thumbnail_url?: string;
  video_id?: string;
  object_type?: string;
  object_story_spec?: Record<string, unknown>;
  asset_feed_spec?: Record<string, unknown>;
  call_to_action_type?: CallToActionType;
  link_url?: string;
  // Derived locally via effectiveLinkUrl — NOT a real Meta field, so it
  // must never be added to CREATIVE_DEFAULT_FIELDS (Graph API rejects it with #100).
  effective_link_url?: string;
  effective_object_story_id?: string;
  status?: string;
  url_tags?: string;
  instagram_user_id?: string;
  source_instagram_media_id?: string;
  effective_instagram_media_id?: string;
  degrees_of_freedom_spec?: Record<string, unknown>;
  destination_spec?: Record<string, unknown>;
  wamo_whatsapp_identity_spec?: Record<string, unknown>;
  adlabels?: Array<{ id?: string; name?: string }>;
  authorization_category?: string;
  effective_authorization_category?: string;
}

/** Fields this server derives locally; they are stripped before hitting Meta. */
export const SYNTHETIC_CREATIVE_FIELDS = ["effective_link_url"] as const;

/** Real fields effectiveLinkUrl reads to derive effective_link_url. */
export const EFFECTIVE_LINK_URL_SOURCE_FIELDS = [
  "link_url",
  "object_story_spec",
  "asset_feed_spec",
] as const;

export interface ImageUploadResult {
  images: Record<
    string,
    {
      hash: string;
      url: string;
      name?: string;
      width?: number;
      height?: number;
    }
  >;
}

export const CREATIVE_DEFAULT_FIELDS = [
  "id",
  "name",
  "title",
  "body",
  "image_hash",
  "image_url",
  "thumbnail_url",
  "object_story_spec",
  "asset_feed_spec",
  "call_to_action_type",
  "link_url",
  "effective_object_story_id",
  "status",
  "url_tags",
  "video_id",
  "object_type",
  "effective_instagram_media_id",
  "source_instagram_media_id",
] as const;
