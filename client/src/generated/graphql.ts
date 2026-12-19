import type { DocumentTypeDecoration } from '@graphql-typed-document-node/core';
export type Maybe<T> = T | null;
export type InputMaybe<T> = Maybe<T>;
export type Exact<T extends { [key: string]: unknown }> = { [K in keyof T]: T[K] };
export type MakeOptional<T, K extends keyof T> = Omit<T, K> & { [SubKey in K]?: Maybe<T[SubKey]> };
export type MakeMaybe<T, K extends keyof T> = Omit<T, K> & { [SubKey in K]: Maybe<T[SubKey]> };
export type MakeEmpty<T extends { [key: string]: unknown }, K extends keyof T> = { [_ in K]?: never };
export type Incremental<T> = T | { [P in keyof T]?: P extends ' $fragmentName' | '__typename' ? T[P] : never };
/** All built-in and custom scalars, mapped to their actual values */
export type Scalars = {
  ID: { input: string; output: string; }
  String: { input: string; output: string; }
  Boolean: { input: boolean; output: boolean; }
  Int: { input: number; output: number; }
  Float: { input: number; output: number; }
  Id: { input: string; output: string; }
  Instant: { input: string; output: string; }
};

export type AcceptAccountInvitationInput = {
  /**
   * Must be true to move out of your current account: what you made there
   * stays behind and you can no longer open it. Not needed when you are
   * already in the inviting account.
   */
  leaveCurrentAccount?: InputMaybe<Scalars['Boolean']['input']>;
  /** The `invitation` parameter of the link. */
  token: Scalars['String']['input'];
};

export type AccessTokenStatus =
  | 'ACTIVE'
  | 'EXPIRED'
  | 'REVOKED';

export type AccountConnectionFilters = {
  name?: InputMaybe<Scalars['String']['input']>;
};

export type AccountConnectionInput = {
  connection: ConnectionInput;
  filters?: InputMaybe<AccountConnectionFilters>;
};

export type AccountRole =
  | 'MEMBER'
  | 'OWNER';

/** The accounting providers a workspace can connect. Both serve the same simulated dataset in QUICKBOOKS_MODE=local. */
export type AccountingProvider =
  | 'QUICKBOOKS'
  | 'XERO';

export type AddDriveAlbumEntryInput = {
  albumId: Scalars['Id']['input'];
  entryId: Scalars['Id']['input'];
  idempotencyKey: Scalars['String']['input'];
};

export type AddProjectMemberFields = {
  projectId: Scalars['Id']['input'];
  role: ProjectMembershipRole;
  userId: Scalars['Id']['input'];
};

export type AddProjectMemberInput = {
  fields: AddProjectMemberFields;
  idempotencyKey: Scalars['String']['input'];
};

/** Apple's push gateway an iPhone's device token belongs to. */
export type ApnsEnvironment =
  /** TestFlight and App Store builds (aps-environment production). */
  | 'PRODUCTION'
  /** Development-signed builds run from Xcode (aps-environment development). */
  | 'SANDBOX';

export type BeginQuickBooksAuthorizationInput = {
  /** Where Intuit redirects back after consent (must be registered on the Intuit app). */
  redirectUri: Scalars['String']['input'];
};

export type CfoConnectMyBooksInput = {
  idempotencyKey: Scalars['String']['input'];
  /** Which accounting provider to connect; defaults to QUICKBOOKS. */
  provider?: InputMaybe<AccountingProvider>;
};

export type CfoExportClientStatementsXlsxInput = {
  /** Whose books to export: the advisor may pass any client; a client only themself. */
  clientUserId: Scalars['Id']['input'];
  idempotencyKey: Scalars['String']['input'];
  /** Which statements to include; defaults to ALL. */
  statement?: InputMaybe<QuickBooksStatementExportKind>;
};

export type CfoInviteClientInput = {
  email: Scalars['String']['input'];
  idempotencyKey: Scalars['String']['input'];
  /** Where the invite email's button points (the composed site's /login). */
  signInUrl: Scalars['String']['input'];
  /** The product name for the invite email (the composed site's name). */
  siteName: Scalars['String']['input'];
};

export type CfoInviteStatus =
  | 'ACCEPTED'
  | 'PENDING'
  | 'REVOKED';

export type CfoRevokeInviteInput = {
  inviteId: Scalars['Id']['input'];
};

export type CfoRole =
  | 'ADVISOR'
  | 'CLIENT';

export type CheckoutMode =
  /** A one-off charge (the default; buyers are anonymous). */
  | 'PAYMENT'
  /** Recurring billing; the session belongs to an authenticated user. */
  | 'SUBSCRIPTION';

export type CheckoutProvider =
  /** Sandbox-only simulated checkout (PAYMENTS_MODE=local); no real payment. */
  | 'LOCAL'
  /** Stripe hosted Checkout (PAYMENTS_MODE=stripe). */
  | 'STRIPE';

export type CheckoutSessionStatus =
  | 'PAID'
  | 'PENDING';

export type CompleteQuickBooksAuthorizationInput = {
  /** The authorization code from Intuit's callback query string. */
  code: Scalars['String']['input'];
  idempotencyKey: Scalars['String']['input'];
  /** The connected company's realm id from Intuit's callback query string. */
  realmId: Scalars['String']['input'];
  /** The exact redirectUri the authorization began with. */
  redirectUri: Scalars['String']['input'];
  /** The opaque state from Intuit's callback query string. */
  state: Scalars['String']['input'];
};

export type CompleteTestCheckoutSessionInput = {
  sessionId: Scalars['Id']['input'];
};

export type ConnectQuickBooksInput = {
  idempotencyKey: Scalars['String']['input'];
  /** Which accounting provider to connect; defaults to QUICKBOOKS. */
  provider?: InputMaybe<AccountingProvider>;
};

export type ConnectionInput = {
  pagination: PaginationInput;
  /** Empty ([]): newest first (rowCreatedAt desc), then id. */
  sort: Array<SortOrderInput>;
};

export type CreateAccessTokenInput = {
  /** Days until it expires: 1 to 365, default 90. */
  expiresInDays?: InputMaybe<Scalars['Int']['input']>;
  /** What will use the token ("nightly export", "kiosk in the shop"); 1 to 80 characters. */
  name: Scalars['String']['input'];
  /** Operators only: the token may use operator-only fields while its creator is an operator. */
  operator?: InputMaybe<Scalars['Boolean']['input']>;
  /** Refuse every mutation made with the token. */
  readOnly?: InputMaybe<Scalars['Boolean']['input']>;
};

export type CreateAccountFields = {
  name: Scalars['String']['input'];
};

export type CreateAccountInput = {
  fields: CreateAccountFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateBillingPortalSessionInput = {
  /** The web app's origin (window.location.origin); the portal's return URL is built from it. */
  origin: Scalars['String']['input'];
};

export type CreateCheckoutSessionFields = {
  /** The web app's origin (window.location.origin); success/cancel redirects are built from it. */
  origin: Scalars['String']['input'];
  /** Which catalog product to charge for; omitted means the storefront's default product. */
  productKey?: InputMaybe<Scalars['String']['input']>;
  /**
   * Optional same-origin path (e.g. "/orders") the checkout journey hands the
   * buyer back to: after server-verified payment the success page sends them
   * there with ?session=<id>, and the cancelled page links back to it. Must
   * start with a single "/", no scheme, at most 512 characters; anything else
   * is INVALID_ARGUMENT. Omitted keeps the kernel's own pages as the end.
   */
  returnPath?: InputMaybe<Scalars['String']['input']>;
};

export type CreateCheckoutSessionInput = {
  fields: CreateCheckoutSessionFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateDriveAlbumFields = {
  name: Scalars['String']['input'];
};

export type CreateDriveAlbumInput = {
  fields: CreateDriveAlbumFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateDriveFolderFields = {
  name: Scalars['String']['input'];
  /** The destination folder; null/omitted creates at the library root. */
  parentId?: InputMaybe<Scalars['Id']['input']>;
};

export type CreateDriveFolderInput = {
  fields: CreateDriveFolderFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateEntryFieldFields = {
  fieldType: EntryFieldType;
  label: Scalars['String']['input'];
  /** Choices for SELECT fields; ignored for every other type. */
  options?: InputMaybe<Array<Scalars['String']['input']>>;
  required?: InputMaybe<Scalars['Boolean']['input']>;
};

export type CreateEntryFieldInput = {
  fields: CreateEntryFieldFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateEntryRecordFields = {
  valuesJson: Scalars['String']['input'];
};

export type CreateEntryRecordInput = {
  fields: CreateEntryRecordFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateProjectFields = {
  description?: InputMaybe<Scalars['String']['input']>;
  name: Scalars['String']['input'];
};

export type CreateProjectInput = {
  fields: CreateProjectFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateSongFields = {
  artist: Scalars['String']['input'];
  chartRank: Scalars['Int']['input'];
  genre: Scalars['String']['input'];
  notes?: InputMaybe<Scalars['String']['input']>;
  streamsBillions?: InputMaybe<Scalars['Float']['input']>;
  title: Scalars['String']['input'];
  year: Scalars['Int']['input'];
};

export type CreateSongInput = {
  fields: CreateSongFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateSubscriptionCheckoutSessionFields = {
  /** The web app's origin (window.location.origin); success/cancel redirects are built from it. */
  origin: Scalars['String']['input'];
  /** Which catalog plan to subscribe to; omitted means the default plan. */
  productKey?: InputMaybe<Scalars['String']['input']>;
  /**
   * Optional same-origin path (e.g. "/orders") the checkout journey hands the
   * buyer back to: after server-verified payment the success page sends them
   * there with ?session=<id>, and the cancelled page links back to it. Must
   * start with a single "/", no scheme, at most 512 characters; anything else
   * is INVALID_ARGUMENT. Omitted keeps the kernel's own pages as the end.
   */
  returnPath?: InputMaybe<Scalars['String']['input']>;
};

export type CreateSubscriptionCheckoutSessionInput = {
  fields: CreateSubscriptionCheckoutSessionFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateUploadFields = {
  /** Must be on the profile's content-type allowlist (Services/Storage/StorageConfig.ts). */
  contentType: Scalars['String']['input'];
  /** The admission profile; DEFAULT when omitted. */
  profile?: InputMaybe<UploadProfile>;
  /** Declared size; validated against the profile's cap, re-checked at finalize. */
  sizeBytes: Scalars['Int']['input'];
  visibility: UploadVisibility;
};

export type CreateUploadInput = {
  fields: CreateUploadFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreateUserFields = {
  accountId: Scalars['Id']['input'];
  displayName: Scalars['String']['input'];
  email: Scalars['String']['input'];
};

export type CreateUserInput = {
  fields: CreateUserFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CreditAttachDocumentInput = {
  /** The dropped file's name, for the document list. */
  fileName?: InputMaybe<Scalars['String']['input']>;
  idempotencyKey: Scalars['String']['input'];
  lcId: Scalars['Id']['input'];
  /** A READY application/pdf upload (the dropped supporting document). */
  uploadId: Scalars['Id']['input'];
};

export type CreditDeleteLcInput = {
  lcId: Scalars['Id']['input'];
};

export type CreditDocumentKind =
  | 'BILL_OF_LADING'
  | 'COMMERCIAL_INVOICE'
  | 'OTHER'
  | 'PACKING_LIST';

export type CreditFindingSeverity =
  | 'DISCREPANCY'
  | 'OK'
  | 'WARNING';

export type CreditIngestLcInput = {
  idempotencyKey: Scalars['String']['input'];
  /** A READY application/pdf upload (the dropped LC). */
  uploadId: Scalars['Id']['input'];
};

export type CreditRemoveDocumentInput = {
  documentId: Scalars['Id']['input'];
};

export type DeleteDriveAlbumInput = {
  objectId: Scalars['Id']['input'];
};

export type DeleteDriveEntryInput = {
  objectId: Scalars['Id']['input'];
};

export type DeleteEntryFieldInput = {
  objectId: Scalars['Id']['input'];
};

export type DeleteEntryRecordInput = {
  objectId: Scalars['Id']['input'];
};

export type DeleteMyAccountInput = {
  /** Must be true: the client asked the person to confirm. */
  confirm: Scalars['Boolean']['input'];
};

export type DeleteSongInput = {
  objectId: Scalars['Id']['input'];
};

export type DeleteUploadInput = {
  uploadId: Scalars['Id']['input'];
};

export type DriveEntryConnectionFilters = {
  /** Entries that appear in this album (owner-checked). */
  albumId?: InputMaybe<Scalars['Id']['input']>;
  /** Children of this folder. Overrides rootOnly. */
  folderId?: InputMaybe<Scalars['Id']['input']>;
  /** True lists the trash; otherwise trashed entries are excluded. */
  inTrash?: InputMaybe<Scalars['Boolean']['input']>;
  kind?: InputMaybe<DriveEntryKind>;
  /** When true (and no folderId), only entries at the library root. */
  rootOnly?: InputMaybe<Scalars['Boolean']['input']>;
  /** Case-insensitive substring match across name and caption. */
  search?: InputMaybe<Scalars['String']['input']>;
  /** True keeps only starred entries. */
  starred?: InputMaybe<Scalars['Boolean']['input']>;
};

export type DriveEntryConnectionInput = {
  connection: ConnectionInput;
  filters?: InputMaybe<DriveEntryConnectionFilters>;
};

export type DriveEntryKind =
  | 'FILE'
  | 'FOLDER';

export type EntryFieldType =
  | 'DATE'
  | 'NUMBER'
  | 'SELECT'
  | 'TEXT'
  | 'YESNO';

export type EntryRecordConnectionFilters = {
  /** Case-insensitive substring match across the record's text cell values. */
  search?: InputMaybe<Scalars['String']['input']>;
};

export type EntryRecordConnectionInput = {
  connection: ConnectionInput;
  filters?: InputMaybe<EntryRecordConnectionFilters>;
};

export type ExportQuickBooksStatementsXlsxInput = {
  idempotencyKey: Scalars['String']['input'];
  /** Which statements to include; defaults to ALL. */
  statement?: InputMaybe<QuickBooksStatementExportKind>;
};

export type FinalizeUploadInput = {
  uploadId: Scalars['Id']['input'];
};

export type FlowAddLineInput = {
  idempotencyKey: Scalars['String']['input'];
  label: Scalars['String']['input'];
  linkedCategory?: InputMaybe<Scalars['String']['input']>;
  section: FlowSection;
  templateId: Scalars['Id']['input'];
};

export type FlowCreateTemplateInput = {
  idempotencyKey: Scalars['String']['input'];
  /** 1-24 grid months. */
  monthCount: Scalars['Int']['input'];
  name: Scalars['String']['input'];
  /** Seed one linked row per P&L category with budgets from the latest actual month (requires connected books). */
  seedFromActuals?: InputMaybe<Scalars['Boolean']['input']>;
  /** First grid month as YYYY-MM. */
  startMonth: Scalars['String']['input'];
};

export type FlowDeleteTemplateInput = {
  templateId: Scalars['Id']['input'];
};

export type FlowExportTemplateXlsxInput = {
  idempotencyKey: Scalars['String']['input'];
  templateId: Scalars['Id']['input'];
};

export type FlowImportTemplateXlsxInput = {
  idempotencyKey: Scalars['String']['input'];
  name: Scalars['String']['input'];
  /** A READY xlsx upload whose Budget sheet has the shape the export produces. */
  uploadId: Scalars['Id']['input'];
};

export type FlowRemoveLineInput = {
  lineId: Scalars['Id']['input'];
};

export type FlowRenameTemplateInput = {
  name: Scalars['String']['input'];
  templateId: Scalars['Id']['input'];
};

export type FlowSection =
  | 'EXPENSES'
  | 'INCOME';

export type FlowUpdateLineInput = {
  /** The full row of planned amounts (exactly monthCount entries, integer minor units). */
  budgetsMinorUnits?: InputMaybe<Array<Scalars['Int']['input']>>;
  label?: InputMaybe<Scalars['String']['input']>;
  lineId: Scalars['Id']['input'];
  /** Pass an empty string to clear the link; omit to leave it unchanged. */
  linkedCategory?: InputMaybe<Scalars['String']['input']>;
};

export type InterpretDocumentInput = {
  /** A READY application/pdf upload (the dropped document). */
  uploadId: Scalars['Id']['input'];
};

export type InviteToAccountInput = {
  /** The person joins as MEMBER; an owner can make them an owner afterwards. */
  email: Scalars['String']['input'];
};

export type JobRunStatus =
  /** The handler threw; error carries the message. */
  | 'FAILED'
  /** A continuable run waiting for its next step (due at scheduledFor). */
  | 'QUEUED'
  /** The run claimed its due time and is executing (or crashed mid-run). */
  | 'RUNNING'
  /** The handler completed. */
  | 'SUCCEEDED';

export type LiveTicketInput = {
  /** 1 to 20 topics; the whole request is refused if any one is. */
  topics: Array<LiveTopicInput>;
};

/** A topic a page asks to follow: a key declared in Services/Live/LiveTopics.ts. */
export type LiveTopicInput = {
  key: Scalars['String']['input'];
  /** The resource to follow, for memberOnly topics only (for example a project id). */
  resourceId?: InputMaybe<Scalars['String']['input']>;
};

export type MoveDriveEntryInput = {
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
  /** The destination folder; null moves the entry to the library root. */
  parentId?: InputMaybe<Scalars['Id']['input']>;
};

export type PaginationInput = {
  after?: InputMaybe<Scalars['String']['input']>;
  first: Scalars['Int']['input'];
};

export type PitchCreateDeckInput = {
  companyName: Scalars['String']['input'];
  idempotencyKey: Scalars['String']['input'];
  name: Scalars['String']['input'];
  tagline?: InputMaybe<Scalars['String']['input']>;
};

export type PitchDeleteDeckInput = {
  deckId: Scalars['Id']['input'];
};

export type PitchExportDeckPdfInput = {
  deckId: Scalars['Id']['input'];
  idempotencyKey: Scalars['String']['input'];
};

/** The fixed deck outline; every deck has one slide of each kind. */
export type PitchSlideKind =
  | 'ASK'
  | 'COVER'
  | 'MARGINS'
  | 'REVENUE'
  | 'RUNWAY'
  | 'TRACTION';

export type PitchUpdateDeckInput = {
  accentColor?: InputMaybe<Scalars['String']['input']>;
  companyName?: InputMaybe<Scalars['String']['input']>;
  deckId: Scalars['Id']['input'];
  /** A READY image upload to brand the cover; empty string clears; omit to leave unchanged. */
  logoUploadId?: InputMaybe<Scalars['String']['input']>;
  name?: InputMaybe<Scalars['String']['input']>;
  /** Pass an empty string to clear; omit to leave unchanged. */
  tagline?: InputMaybe<Scalars['String']['input']>;
};

export type PitchUpdateSlideInput = {
  body?: InputMaybe<Scalars['String']['input']>;
  included?: InputMaybe<Scalars['Boolean']['input']>;
  slideId: Scalars['Id']['input'];
  title?: InputMaybe<Scalars['String']['input']>;
};

export type ProjectConnectionFilters = {
  name?: InputMaybe<Scalars['String']['input']>;
  statuses?: InputMaybe<Array<ProjectStatus>>;
};

export type ProjectConnectionInput = {
  connection: ConnectionInput;
  filters?: InputMaybe<ProjectConnectionFilters>;
};

export type ProjectMembershipRole =
  | 'EDITOR'
  | 'OWNER'
  | 'VIEWER';

export type ProjectStatus =
  | 'ACTIVE'
  | 'ARCHIVED';

export type PurchaseConnectionInput = {
  connection: ConnectionInput;
};

export type PushDevicePlatform =
  /** An Android device via FCM. Registration rails exist; the transport is the C1b follow-up. */
  | 'ANDROID'
  /** An iPhone/iPad via APNs. Registration rails exist; the transport is the C1b follow-up. */
  | 'IOS'
  /** A browser, via Web Push (the only channel with a live transport today). */
  | 'WEB';

export type QuickBooksInvoiceStatus =
  | 'OPEN'
  | 'OVERDUE'
  | 'PAID';

export type QuickBooksInvoicesFilters = {
  statuses?: InputMaybe<Array<QuickBooksInvoiceStatus>>;
};

export type QuickBooksInvoicesInput = {
  filters?: InputMaybe<QuickBooksInvoicesFilters>;
};

export type QuickBooksMode =
  | 'INTUIT'
  | 'LOCAL';

/** Which statements an xlsx export includes. */
export type QuickBooksStatementExportKind =
  | 'ALL'
  | 'BALANCE_SHEET'
  | 'PROFIT_AND_LOSS';

export type RegisterDriveFileFields = {
  caption?: InputMaybe<Scalars['String']['input']>;
  /** Photo lens: the EXIF capture time the client extracted before finalize. */
  capturedTime?: InputMaybe<Scalars['Instant']['input']>;
  name: Scalars['String']['input'];
  /** The destination folder; null/omitted registers at the library root. */
  parentId?: InputMaybe<Scalars['Id']['input']>;
  /** Photo lens: a sibling WebP thumbnail filed through the kernel. */
  thumbUploadId?: InputMaybe<Scalars['Id']['input']>;
  /** A finalized (READY) upload of the caller's, not yet registered. */
  uploadId: Scalars['Id']['input'];
};

export type RegisterDriveFileInput = {
  fields: RegisterDriveFileFields;
  idempotencyKey: Scalars['String']['input'];
};

export type RegisterPushDeviceInput = {
  /**
   * IOS only: which APNs gateway the token is for (the app's aps-environment
   * entitlement). Absent: the backend's APNS_ENVIRONMENT (production).
   */
  apnsEnvironment?: InputMaybe<ApnsEnvironment>;
  /** Unique per browser/device; registration upserts on it. */
  endpoint: Scalars['String']['input'];
  platform: PushDevicePlatform;
  /** The full browser PushSubscription JSON (endpoint + keys.p256dh + keys.auth) for WEB. */
  subscriptionJson: Scalars['String']['input'];
};

export type RemoveAccountMemberInput = {
  userId: Scalars['Id']['input'];
};

export type RemoveDriveAlbumEntryInput = {
  albumId: Scalars['Id']['input'];
  entryId: Scalars['Id']['input'];
};

export type RemoveProjectMemberInput = {
  objectId: Scalars['Id']['input'];
};

export type RenameAccountInput = {
  /** Plain text: links and web addresses are removed; at most 60 characters. */
  name: Scalars['String']['input'];
};

export type RenameDriveAlbumInput = {
  idempotencyKey: Scalars['String']['input'];
  name: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

export type RenameDriveEntryInput = {
  idempotencyKey: Scalars['String']['input'];
  name: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

export type ReplaceDriveEntryMediaInput = {
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
  /** The replacement thumbnail; null/omitted drops the old one. */
  thumbUploadId?: InputMaybe<Scalars['Id']['input']>;
  /** The freshly filed replacement upload (READY, caller-owned). */
  uploadId: Scalars['Id']['input'];
};

export type RestoreDriveEntryInput = {
  objectId: Scalars['Id']['input'];
};

export type RevokeAccessTokenInput = {
  objectId: Scalars['Id']['input'];
};

export type RevokeAccountInvitationInput = {
  objectId: Scalars['Id']['input'];
};

export type SchemaFormUpdateInput = {
  objectId: Scalars['Id']['input'];
};

export type SetAccountMemberRoleInput = {
  role: AccountRole;
  userId: Scalars['Id']['input'];
};

export type SetDriveEntryCaptionInput = {
  /** Null clears the caption. */
  caption?: InputMaybe<Scalars['String']['input']>;
  objectId: Scalars['Id']['input'];
};

export type SetDriveEntryStarredInput = {
  objectId: Scalars['Id']['input'];
  starred: Scalars['Boolean']['input'];
};

export type ShareDriveEntryInput = {
  objectId: Scalars['Id']['input'];
  /** True flips the underlying upload PUBLIC; false back to PRIVATE. */
  shared: Scalars['Boolean']['input'];
};

export type ShipmentTerm =
  | 'ALLOWED'
  | 'NOT_ALLOWED'
  | 'NOT_STATED';

export type SongConnectionFilters = {
  /** Case-insensitive substring match across title, artist, genre, and notes. */
  search?: InputMaybe<Scalars['String']['input']>;
};

export type SongConnectionInput = {
  connection: ConnectionInput;
  filters?: InputMaybe<SongConnectionFilters>;
};

export type SortDirection =
  | 'asc'
  | 'desc';

export type SortOrderInput = {
  direction: SortDirection;
  fieldName: Scalars['String']['input'];
};

export type SubscriptionInterval =
  | 'MONTH'
  | 'YEAR';

export type SubscriptionStatus =
  | 'ACTIVE'
  | 'CANCELED'
  | 'PAST_DUE';

export type TrashDriveEntryInput = {
  objectId: Scalars['Id']['input'];
};

export type UnregisterPushDeviceInput = {
  endpoint: Scalars['String']['input'];
};

export type UpdateEntryFieldFields = {
  label?: InputMaybe<Scalars['String']['input']>;
  options?: InputMaybe<Array<Scalars['String']['input']>>;
  required?: InputMaybe<Scalars['Boolean']['input']>;
};

export type UpdateEntryFieldInput = {
  fields: UpdateEntryFieldFields;
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

export type UpdateEntryRecordFields = {
  valuesJson: Scalars['String']['input'];
};

export type UpdateEntryRecordInput = {
  fields: UpdateEntryRecordFields;
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

export type UpdateProjectFields = {
  description?: InputMaybe<Scalars['String']['input']>;
  doArchive?: InputMaybe<Scalars['Boolean']['input']>;
  name?: InputMaybe<Scalars['String']['input']>;
};

export type UpdateProjectInput = {
  fields: UpdateProjectFields;
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

export type UpdateProjectMemberFields = {
  role: ProjectMembershipRole;
};

export type UpdateProjectMemberInput = {
  fields: UpdateProjectMemberFields;
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

export type UpdateSongFields = {
  artist?: InputMaybe<Scalars['String']['input']>;
  chartRank?: InputMaybe<Scalars['Int']['input']>;
  genre?: InputMaybe<Scalars['String']['input']>;
  notes?: InputMaybe<Scalars['String']['input']>;
  streamsBillions?: InputMaybe<Scalars['Float']['input']>;
  title?: InputMaybe<Scalars['String']['input']>;
  year?: InputMaybe<Scalars['Int']['input']>;
};

export type UpdateSongInput = {
  fields: UpdateSongFields;
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

export type UpdateUserFields = {
  /** A READY PUBLIC upload id from the storage kernel (Settings avatar flow). */
  avatarUploadId?: InputMaybe<Scalars['Id']['input']>;
  displayName?: InputMaybe<Scalars['String']['input']>;
  status?: InputMaybe<UserStatus>;
};

export type UpdateUserInput = {
  fields: UpdateUserFields;
  idempotencyKey: Scalars['String']['input'];
  objectId: Scalars['Id']['input'];
};

/** Admission profiles (Services/Storage/StorageConfig.ts): each surface's allowlist and size cap. */
export type UploadProfile =
  /** The original avatar-era rules: a small allowlist at 20MB. */
  | 'DEFAULT'
  /** The drive surface (Files/Images packs): broad document and media types at 100MB. */
  | 'DRIVE'
  /** Photo, audio and video apps: images, audio and video at 1GiB. */
  | 'MEDIA';

export type UploadStatus =
  /** The slot exists; bytes have not been verified yet. */
  | 'PENDING'
  /** Bytes are verified and the file is servable. */
  | 'READY';

export type UploadVisibility =
  /** Only the owner can mint a short-lived download URL. */
  | 'PRIVATE'
  /** Anyone with the file URL can read it (stable /file/<id> serving URL). */
  | 'PUBLIC';

export type UserConnectionFilters = {
  displayName?: InputMaybe<Scalars['String']['input']>;
  email?: InputMaybe<Scalars['String']['input']>;
  /** Test persona users are left out unless true. */
  includeTestPersonas?: InputMaybe<Scalars['Boolean']['input']>;
  statuses?: InputMaybe<Array<UserStatus>>;
};

export type UserConnectionInput = {
  connection: ConnectionInput;
  filters?: InputMaybe<UserConnectionFilters>;
};

export type UserStatus =
  | 'ACTIVE'
  | 'DISABLED';

export type WriteFileFields = {
  /** The file bytes, base64-encoded; decoded size is held to the same cap as a browser upload. */
  bytesBase64: Scalars['String']['input'];
  /** Must be on the kernel's content-type allowlist (Services/Storage/StorageConfig.ts). */
  contentType: Scalars['String']['input'];
  /** Optional download-friendly name recorded on the upload (e.g. a generated document's). */
  fileName?: InputMaybe<Scalars['String']['input']>;
  visibility: UploadVisibility;
};

export type WriteFileInput = {
  fields: WriteFileFields;
  idempotencyKey: Scalars['String']['input'];
};

export type CurrentUserQueryVariables = Exact<{ [key: string]: never; }>;


export type CurrentUserQuery = { __typename?: 'Query', currentUser: { __typename?: 'User', id: string, email: string, displayName: string, account: { __typename?: 'Account', id: string, name: string } | null } };

export type UpdateUserMutationVariables = Exact<{
  input: UpdateUserInput;
}>;


export type UpdateUserMutation = { __typename?: 'Mutation', updateUser: { __typename?: 'User', id: string, displayName: string } };

export type AccessTokensQueryVariables = Exact<{ [key: string]: never; }>;


export type AccessTokensQuery = { __typename?: 'Query', accessTokens: Array<{ __typename?: 'AccessToken', id: string, name: string, displayPrefix: string, readOnly: boolean, operator: boolean, status: AccessTokenStatus, createdTime: string, expiresTime: string, lastUsedTime: string | null, lastUsedIp: string | null, lastUsedUserAgent: string | null }> };

export type CreateAccessTokenMutationVariables = Exact<{
  input: CreateAccessTokenInput;
}>;


export type CreateAccessTokenMutation = { __typename?: 'Mutation', createAccessToken: { __typename?: 'CreatedAccessToken', secret: string, accessToken: { __typename?: 'AccessToken', id: string, name: string, readOnly: boolean, expiresTime: string } } };

export type RevokeAccessTokenMutationVariables = Exact<{
  input: RevokeAccessTokenInput;
}>;


export type RevokeAccessTokenMutation = { __typename?: 'Mutation', revokeAccessToken: { __typename?: 'AccessToken', id: string, status: AccessTokenStatus } };

export class TypedDocumentString<TResult, TVariables>
  extends String
  implements DocumentTypeDecoration<TResult, TVariables>
{
  __apiType?: NonNullable<DocumentTypeDecoration<TResult, TVariables>['__apiType']>;
  private value: string;
  public __meta__?: Record<string, any> | undefined;

  constructor(value: string, __meta__?: Record<string, any> | undefined) {
    super(value);
    this.value = value;
    this.__meta__ = __meta__;
  }

  override toString(): string & DocumentTypeDecoration<TResult, TVariables> {
    return this.value;
  }
}

export const CurrentUserDocument = new TypedDocumentString(`
    query CurrentUser {
  currentUser {
    id
    email
    displayName
    account {
      id
      name
    }
  }
}
    `) as unknown as TypedDocumentString<CurrentUserQuery, CurrentUserQueryVariables>;
export const UpdateUserDocument = new TypedDocumentString(`
    mutation UpdateUser($input: UpdateUserInput!) {
  updateUser(input: $input) {
    id
    displayName
  }
}
    `) as unknown as TypedDocumentString<UpdateUserMutation, UpdateUserMutationVariables>;
export const AccessTokensDocument = new TypedDocumentString(`
    query AccessTokens {
  accessTokens {
    id
    name
    displayPrefix
    readOnly
    operator
    status
    createdTime
    expiresTime
    lastUsedTime
    lastUsedIp
    lastUsedUserAgent
  }
}
    `) as unknown as TypedDocumentString<AccessTokensQuery, AccessTokensQueryVariables>;
export const CreateAccessTokenDocument = new TypedDocumentString(`
    mutation CreateAccessToken($input: CreateAccessTokenInput!) {
  createAccessToken(input: $input) {
    secret
    accessToken {
      id
      name
      readOnly
      expiresTime
    }
  }
}
    `) as unknown as TypedDocumentString<CreateAccessTokenMutation, CreateAccessTokenMutationVariables>;
export const RevokeAccessTokenDocument = new TypedDocumentString(`
    mutation RevokeAccessToken($input: RevokeAccessTokenInput!) {
  revokeAccessToken(input: $input) {
    id
    status
  }
}
    `) as unknown as TypedDocumentString<RevokeAccessTokenMutation, RevokeAccessTokenMutationVariables>;