export class ApiError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function parseErrorResponse(res) {
  try {
    const data = await res.json();
    if (data && data.error) {
      return new ApiError(res.status, data.error.code || 'ERROR', data.error.message, data.error.details);
    }
  } catch {
    // Non-JSON response fallback
  }
  return new ApiError(res.status, 'HTTP_ERROR', `Request failed with status ${res.status}.`);
}

export async function apiRequest(path, options = {}) {
  const { body, headers, method = 'GET', signal } = options;
  const finalHeaders = { ...headers };
  let payload = body;

  if (body && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && typeof body === 'object') {
    finalHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(path, {
    method,
    headers: finalHeaders,
    body: payload,
    credentials: 'same-origin',
    signal,
  });

  if (!res.ok) {
    throw await parseErrorResponse(res);
  }

  if (res.status === 204) return null;
  return res.json();
}

export function uploadPartWithProgress({ uploadId, partNumber, blob, sha256, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/uploads/${encodeURIComponent(uploadId)}/parts/${partNumber}`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (sha256) {
      xhr.setRequestHeader('X-Chunk-SHA256', sha256);
    }

    const abortHandler = () => {
      xhr.abort();
    };
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException('Upload aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(event.loaded);
      }
    });

    xhr.addEventListener('load', () => {
      if (signal) signal.removeEventListener('abort', abortHandler);
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // Ignore parse error; handled below
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      if (data && data.error) {
        reject(new ApiError(xhr.status, data.error.code, data.error.message, data.error.details));
      } else {
        reject(new ApiError(xhr.status, 'UPLOAD_FAILED', `Chunk upload failed (${xhr.status}).`));
      }
    });

    xhr.addEventListener('error', () => {
      if (signal) signal.removeEventListener('abort', abortHandler);
      reject(new ApiError(0, 'NETWORK_ERROR', 'Network error while uploading chunk.'));
    });

    xhr.addEventListener('abort', () => {
      if (signal) signal.removeEventListener('abort', abortHandler);
      reject(new DOMException('Upload aborted', 'AbortError'));
    });

    xhr.send(blob);
  });
}

export const api = {
  getConfig: () => apiRequest('/api/config'),
  me: () => apiRequest('/api/auth/me'),
  register: (payload) => apiRequest('/api/auth/register', { method: 'POST', body: payload }),
  login: (payload) => apiRequest('/api/auth/login', { method: 'POST', body: payload }),
  logout: () => apiRequest('/api/auth/logout', { method: 'POST' }),

  initUpload: (payload) => apiRequest('/api/uploads', { method: 'POST', body: payload }),
  getUpload: (id) => apiRequest(`/api/uploads/${encodeURIComponent(id)}`),
  completeUpload: (id) => apiRequest(`/api/uploads/${encodeURIComponent(id)}/complete`, { method: 'POST' }),
  abortUpload: (id) => apiRequest(`/api/uploads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  rotateCode: (uploadId, payload = {}) =>
    apiRequest(`/api/uploads/${encodeURIComponent(uploadId)}/rotate-code`, { method: 'POST', body: payload }),

  getShareMeta: (code) => apiRequest(`/api/shares/${encodeURIComponent(code)}/meta`),
  revokeShare: (shareId) => apiRequest(`/api/shares/${encodeURIComponent(shareId)}/revoke`, { method: 'POST' }),
  updateShare: (shareId, payload) =>
    apiRequest(`/api/shares/${encodeURIComponent(shareId)}`, { method: 'PATCH', body: payload }),

  getHistory: (limit = 50) => apiRequest(`/api/history?limit=${limit}`),
};
