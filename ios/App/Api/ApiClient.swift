import Foundation

/// What `api` needs from sign-in: the token to send now, and a fresh one
/// after the server rejected it. Tokens only, so this directory depends on
/// nothing in `Auth/` (the session refresher there implements it).
protocol SessionTokenProviding {
  /// The current access token (refreshed first when near expiry), or nil when signed out.
  func accessToken() async -> String?
  /// After a 401 for `rejected`: a new token, or nil when the session is gone.
  func refreshedAccessToken(rejecting rejected: String) async -> String?
}

/// A 2xx with no body worth decoding: `let _: NoContent = try await api.delete(...)`.
struct NoContent: Decodable {}

/// Calls the project's own `/api` routes (the phone form of web's
/// `authenticatedFetch`): a relative path on the app's origin, the session
/// token attached, one refresh-and-resend on a 401, JSON both ways, and the
/// retry and error rules of `HttpTransport.send`.
///
///     do {
///       let ride: Ride = try await api.post("/api/rides", body: NewRide(pickup: p), idempotencyKey: tapKey)
///     } catch { banner = ApiError.message(for: error) } // nil if cancelled
///
/// `idempotencyKey`: make one per user intent and reuse it when the person
/// taps again; it goes out as `Idempotency-Key`, and a POST carrying one is
/// retried like a GET. `signedIn: false` is for public routes.
final class ApiClient: @unchecked Sendable {
  private let origin: URL
  private let sessionProvider: SessionTokenProviding?
  private let transport: HttpTransport
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  init(origin: URL, sessionProvider: SessionTokenProviding?, transport: HttpTransport = .shared) {
    self.origin = origin
    self.sessionProvider = sessionProvider
    self.transport = transport
    encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
  }

  func get<Response: Decodable>(_ path: String, signedIn: Bool = true) async throws -> Response {
    try await call("GET", path, body: nil, idempotencyKey: nil, signedIn: signedIn)
  }

  /// A GET's body as it came (2xx only; errors as `get`). `live.query` decodes it per follower.
  func getData(_ path: String, signedIn: Bool = true) async throws -> Data {
    try await perform("GET", path, body: nil, idempotencyKey: nil, signedIn: signedIn).data
  }

  /// A POST of a JSON body as it is, answering the 2xx body's bytes (empty for a 204). `live.room` sends inputs with it.
  func postData(_ path: String, json: Data, signedIn: Bool = true) async throws -> Data {
    try await perform("POST", path, body: json, idempotencyKey: nil, signedIn: signedIn).data
  }

  func post<Response: Decodable>(
    _ path: String, body: some Encodable, idempotencyKey: String? = nil, signedIn: Bool = true
  ) async throws -> Response {
    try await call("POST", path, body: encoder.encode(body), idempotencyKey: idempotencyKey, signedIn: signedIn)
  }

  func put<Response: Decodable>(
    _ path: String, body: some Encodable, idempotencyKey: String? = nil, signedIn: Bool = true
  ) async throws -> Response {
    try await call("PUT", path, body: encoder.encode(body), idempotencyKey: idempotencyKey, signedIn: signedIn)
  }

  func patch<Response: Decodable>(
    _ path: String, body: some Encodable, idempotencyKey: String? = nil, signedIn: Bool = true
  ) async throws -> Response {
    try await call("PATCH", path, body: encoder.encode(body), idempotencyKey: idempotencyKey, signedIn: signedIn)
  }

  func delete<Response: Decodable>(
    _ path: String, idempotencyKey: String? = nil, signedIn: Bool = true
  ) async throws -> Response {
    try await call("DELETE", path, body: nil, idempotencyKey: idempotencyKey, signedIn: signedIn)
  }

  private func call<Response: Decodable>(
    _ method: String, _ path: String, body: Data?, idempotencyKey: String?, signedIn: Bool
  ) async throws -> Response {
    let (data, status, idempotent) = try await perform(
      method, path, body: body, idempotencyKey: idempotencyKey, signedIn: signedIn)
    if Response.self == NoContent.self {
      return NoContent() as! Response
    }
    do {
      return try decoder.decode(Response.self, from: data)
    } catch {
      throw ApiError.server(status: status, safeToRetry: idempotent)
    }
  }

  /// Sends one call and returns its 2xx body; any other answer throws its `ApiError`.
  private func perform(
    _ method: String, _ path: String, body: Data?, idempotencyKey: String?, signedIn: Bool
  ) async throws -> (data: Data, status: Int, idempotent: Bool) {
    guard path.hasPrefix("/"), let url = URL(string: path, relativeTo: origin)?.absoluteURL else {
      preconditionFailure("api paths are relative to the app's origin and URL-encoded, like \"/api/rides\": \(path)")
    }
    let idempotent = ["GET", "PUT", "DELETE"].contains(method) || idempotencyKey != nil
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let body {
      request.httpBody = body
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    if let idempotencyKey {
      request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
    }

    var (data, response): (Data, HTTPURLResponse)
    if signedIn {
      guard let token = await sessionProvider?.accessToken() else {
        throw ApiError.auth(status: 401)
      }
      (data, response) = try await transport.send(Self.signed(request, token), idempotent: idempotent)
      // A 401 is answered before any work is done, so resending is safe.
      if response.statusCode == 401,
         let fresh = await sessionProvider?.refreshedAccessToken(rejecting: token) {
        (data, response) = try await transport.send(Self.signed(request, fresh), idempotent: idempotent)
      }
    } else {
      (data, response) = try await transport.send(request, idempotent: idempotent)
    }

    if let error = ApiError.from(status: response.statusCode, body: data, idempotent: idempotent) {
      throw error
    }
    return (data, response.statusCode, idempotent)
  }

  private static func signed(_ request: URLRequest, _ token: String) -> URLRequest {
    var signed = request
    signed.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    return signed
  }
}
