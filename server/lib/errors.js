// One error type for everything the API reports to a client. Anything else is a bug and becomes a generic 500.
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code, message, details) => new ApiError(400, code, message, details);
export const unauthorized = (message = "Silakan masuk terlebih dahulu.") => new ApiError(401, "unauthorized", message);
export const forbidden = (message = "Anda tidak memiliki izin untuk tindakan ini.") => new ApiError(403, "forbidden", message);
export const notFound = (message = "Data tidak ditemukan.") => new ApiError(404, "not_found", message);
export const conflict = (code, message, details) => new ApiError(409, code, message, details);
export const tooMany = (retryAfterSeconds) => new ApiError(429, "rate_limited", "Terlalu banyak percobaan. Coba lagi sebentar lagi.", { retryAfterSeconds });
export const unavailable = (code, message) => new ApiError(503, code, message);
