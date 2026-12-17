/**
 * Maps raw Agent Plane Dispatcher / Broker / Ruby exception codes into clear,
 * human-readable error messages for T3 Code users. Never leaks internal
 * provider-session UUIDs or raw Ruby exception class names.
 */

const INTERNAL_SESSION_UUID_RE = /provider-session:provider-instance:[^\s.,;)]+/gi;
const RUBY_CLASS_ERROR_RE = /^[A-Z][A-Za-z0-9_]*(?:::[A-Z][A-Za-z0-9_]*)+$/;

function cleanRawMessage(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(INTERNAL_SESSION_UUID_RE, 'Agent Plane session').trim();
}

export function presentBackendError(rawError, context = {}) {
  const {
    reason,
    status,
    repository,
    project,
    template,
    harness,
    model,
  } = context;

  const code = typeof rawError === 'string' ? rawError.trim() : '';
  const lowerCode = code.toLowerCase();
  const cleanReason = cleanRawMessage(reason);

  // If Dispatcher already provided a detailed human-readable reason sentence (not a bare machine code or Ruby class),
  // prefer it for model/validation errors.
  const hasHumanReason = cleanReason.length > 0 &&
    cleanReason !== code &&
    !/^[a-z0-9_]+$/.test(cleanReason) &&
    !RUBY_CLASS_ERROR_RE.test(cleanReason);

  switch (lowerCode) {
    case 'repository_not_allowed':
    case 'unmatched_repository':
      return repository
        ? `Repository '${repository}' is not authorized in Agent Plane. Add it to your Agent Plane project catalog before opening a session.`
        : 'This repository is not authorized in Agent Plane. Add it to your Agent Plane project catalog before opening a session.';

    case 'project_not_allowed':
    case 'unknown_project':
      return project
        ? `Project '${project}' is not configured or not authorized in Agent Plane.`
        : 'This project is not configured or not authorized in Agent Plane.';

    case 'template_not_allowed':
      return template
        ? `Template '${template}' is not permitted for this project in Agent Plane.`
        : 'The requested template is not permitted for this project in Agent Plane.';

    case 'invalid_repository':
      return repository
        ? `Repository '${repository}' is not a valid GitHub repository slug (expected owner/repo).`
        : 'Invalid GitHub repository slug (expected owner/repo).';

    case 'model_not_allowed':
    case 'invalid_model':
      if (hasHumanReason) return cleanReason;
      return model
        ? `Model '${model}' is not allowed${project ? ` for project '${project}'` : ''}${harness ? ` on harness '${harness}'` : ''}.`
        : 'The selected model is not allowed for this project or harness.';

    case 'invalid_thinking_level':
      if (hasHumanReason) return cleanReason;
      return 'The selected thinking level is not supported for this model.';

    case 'invalid_harness':
    case 'harness_not_allowed':
      if (hasHumanReason) return cleanReason;
      return harness
        ? `Harness '${harness}' is not allowed${project ? ` for project '${project}'` : ''}.`
        : 'The requested harness is not allowed for this project.';

    case 'broker_unconfirmed':
    case 'brokerclient::unconfirmed':
      return 'Agent Plane broker could not confirm the session placement. Please retry in a moment.';

    case 'provisioner_unconfirmed':
      return 'Agent Plane workspace provisioner did not confirm startup in time. Please retry.';

    case 'capacity_exhausted':
      return 'Agent Plane has no free harness capacity right now. Suspend an idle session and retry.';

    case 'operation_conflict':
    case 'resume_launch_required':
      return 'The Agent Plane session state changed while starting the turn. Please retry.';

    case 'unknown_session':
      return 'This Agent Plane session no longer exists. Start a new thread to continue.';

    case 'catalog_not_configured':
      return 'Agent Plane Dispatcher catalog is not configured.';

    case 'unauthorized':
      return 'Agent Plane rejected the operator credentials. Re-authenticate your Agent Plane client.';

    default:
      break;
  }

  if (hasHumanReason) {
    return cleanReason;
  }

  const cleaned = cleanRawMessage(code);
  if (cleaned.includes('BrokerClient::Unconfirmed')) {
    return 'Agent Plane broker could not confirm the session placement. Please retry in a moment.';
  }
  if (RUBY_CLASS_ERROR_RE.test(cleaned)) {
    return 'Agent Plane encountered an internal backend error. Please retry in a moment.';
  }
  if (cleaned.length > 0) {
    return cleaned;
  }

  if (status === 403) {
    return repository
      ? `Access to repository '${repository}' was denied by Agent Plane.`
      : 'Access was denied by Agent Plane.';
  }
  if (status === 401) {
    return 'Agent Plane rejected the operator credentials.';
  }
  if (status === 409) {
    return 'The Agent Plane session state changed while starting the turn. Please retry.';
  }
  if (status === 502 || status === 503 || status === 504) {
    return `Agent Plane is temporarily unavailable (HTTP ${status}). Please retry in a moment.`;
  }

  return status
    ? `Agent Plane request failed (HTTP ${status}).`
    : 'Agent Plane operation failed.';
}

export function deriveThreadTitle(rawPrompt) {
  if (typeof rawPrompt !== 'string') return null;

  let text = rawPrompt;
  // Strip T3 interaction mode boilerplate header if present
  text = text.replace(
    /^## T3 Code interaction mode: (?:Default|Plan)\s+[\s\S]*?Treat this mode as active until T3 Code supplies a different interaction-mode instruction\.\s*/i,
    '',
  );
  // Handle T3 /btw side-chat and cross-harness context-handoff wrappers:
  // - Side chats (/btw) are brand-new panes and should derive their title from the trailing User message.
  // - Cross-harness handoffs occur on an already-titled thread, so return null to preserve the existing title.
  const trimmedStart = text.trimStart();
  const isSideChat = /^You are in a side chat beside the main thread\./i.test(trimmedStart) ||
    /(?:^|\r?\n)You are in a side chat beside the main thread\./i.test(text);
  const isContextHandoff = /^(?:Context handoff\s*\(|Provider context handoff\.)/i.test(trimmedStart);
  if (isSideChat || isContextHandoff) {
    if (!isSideChat) {
      return null;
    }
    const userMsgMatches = [...text.matchAll(/(?:^|\r?\n)User message:\s*(?:\r?\n|$)/gi)];
    if (userMsgMatches.length > 0) {
      const lastMatch = userMsgMatches[userMsgMatches.length - 1];
      text = text.slice(lastMatch.index + lastMatch[0].length);
    } else {
      return null;
    }
  }
  // Strip T3 file attachment context/content blocks and inline [File: ...; ref=...] chips
  text = text.replace(/<t3_context\b[^>]*>[\s\S]*?<\/t3_context>/gi, ' ');
  text = text.replace(/<attached_file\b[^>]*>[\s\S]*?<\/attached_file>/gi, ' ');
  text = text.replace(/^\[Attached file "[^"\r\n]+" is saved at: [^\r\n\]]+\][ \t]*$/gm, ' ');
  text = text.replace(/\[File:\s*[^\]\r\n;]+;\s*ref=[^\]\r\n]+\]\s*/gi, ' ');
  // Strip fenced code blocks and inline backticks
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`([^`]+)`/g, '$1');
  // Strip XML-like wrapper tags
  text = text.replace(/<\/?[a-z_][a-z0-9_-]*>/gi, ' ');
  // Collapse whitespace
  text = text.replace(/\s+/g, ' ').trim();
  if (!text || text === '[Attached image]') return null;

  // Strip common conversational filler prefixes
  text = text.replace(/^(?:please\s+|can you\s+|could you\s+|help me\s+|reply with exactly:\s*)/i, '').trim();
  if (!text) return null;

  // Take first sentence/clause if very long
  const firstLine = text.split(/(?:[.!?]\s+|\n)/)[0].trim() || text;
  let candidate = firstLine.length >= 12 ? firstLine : text;

  const MAX_LEN = 60;
  if (candidate.length > MAX_LEN) {
    const slice = candidate.slice(0, MAX_LEN);
    const lastSpace = slice.lastIndexOf(' ');
    candidate = (lastSpace > 20 ? slice.slice(0, lastSpace) : slice).replace(/[,:;\-]+$/, '').trim();
  }

  candidate = candidate.replace(/[.!?]+$/, '').trim();
  if (!candidate) return null;
  return candidate.charAt(0).toUpperCase() + candidate.slice(1);
}
