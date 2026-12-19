// @generated
// This file was automatically generated and should not be edited.

import ApolloAPI

/// Admission profiles (Services/Storage/StorageConfig.ts): each surface's allowlist and size cap.
public enum UploadProfile: String, EnumType {
  /// The original avatar-era rules: a small allowlist at 20MB.
  case `default` = "DEFAULT"
  /// The drive surface (Files/Images packs): broad document and media types at 100MB.
  case drive = "DRIVE"
  /// Photo, audio and video apps: images, audio and video at 1GiB.
  case media = "MEDIA"
}
