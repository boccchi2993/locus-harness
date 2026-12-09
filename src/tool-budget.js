const RENEWAL_INCREMENT = 64;
const NOTICE_REMAINING = 10;
const ERROR_WINDOW = 10;
const PAUSE_ERRORS = 20;
const MAX_CONSECUTIVE_RENEWAL_DENIALS = 3;

export const RENEWAL_TOOL = Object.freeze({
  name: 'renew_tool_budget',
  description: 'Request 64 additional business tool calls for this run when the task is unfinished.',
  inputSchema: Object.freeze({ type: 'object', properties: Object.freeze({}), additionalProperties: false }),
});
const RENEWAL_COMMAND = "mcp call harness renew_tool_budget '{}'";
export const RENEWAL_PROMPT = 'Call `renew_tool_budget` with an empty object to request more business tool calls. '
  + 'In text fallback, use a single JSON fenced block containing {"tool":"renew_tool_budget","input":{}}. '
  + 'If renewal is denied, change approach or report the blocker.';

export function describeArgumentShape(input) {
  const valueType = (value) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return '(none; received ' + valueType(input) + ')';
  }
  return Object.keys(input).map((key) => JSON.stringify(key) + ' (' + valueType(input[key]) + ')').join(', ') || '(none)';
}

export function renewalRequest(args, invalid = false) {
  return {
    kind: 'renewal',
    valid: !invalid && !!args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0,
    received: describeArgumentShape(args),
  };
}

// Standalone MCP compatibility commands. Remote server discovery is
// composed with the host entry, while host tools never reach the ToolPort.
export function hostMcpRequest(name, input) {
  if (name !== 'bash' || typeof input !== 'string') return null;
  if (/^[ \t]*mcp[ \t]+servers\s*$/.test(input)) return { kind: 'servers' };
  if (/^[ \t]*mcp[ \t]+tools[ \t]+harness\s*$/.test(input)) {
    return { kind: 'discovery', output: RENEWAL_TOOL.name + '  ' + RENEWAL_TOOL.description };
  }
  if (/^[ \t]*mcp[ \t]+describe[ \t]+harness[ \t]+renew_tool_budget\s*$/.test(input)) {
    return { kind: 'discovery', output: JSON.stringify(RENEWAL_TOOL, null, 2) };
  }
  const match = /^[ \t]*mcp[ \t]+call[ \t]+harness[ \t]+renew_tool_budget(?=$|[^\w-])([\s\S]*)$/.exec(input);
  if (!match) return null;
  const tail = match[1];
  const raw = tail.trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(raw);
  let args;
  if (/^[ \t]/.test(tail)) {
    try { args = JSON.parse(quoted ? quoted[2] : raw); } catch { /* report shape only */ }
  }
  return renewalRequest(args);
}

export class ToolBudget {
  constructor(initial, { limitRenewals, maxRenewals }) {
    this.initial = initial;
    this.remaining = initial;
    this.limitRenewals = limitRenewals;
    this.maxRenewals = maxRenewals;
    this.renewalsUsed = 0;
    this.consecutiveErrors = 0;
    this.recentBusinessSuccesses = [];
    this.errorWarningDelivered = false;
    this.consecutiveRenewalDenials = 0;
  }

  get total() {
    return this.initial + this.renewalsUsed * RENEWAL_INCREMENT;
  }

  get renewalLimitReached() {
    return this.limitRenewals && this.renewalsUsed >= this.maxRenewals;
  }

  get forcePause() {
    return this.errorWarningDelivered && this.consecutiveErrors >= PAUSE_ERRORS;
  }

  get repeatedRenewalDenial() {
    return this.consecutiveRenewalDenials >= MAX_CONSECUTIVE_RENEWAL_DENIALS;
  }

  recordBusinessCall(success) {
    this.remaining--;
    this.consecutiveRenewalDenials = 0;
    this.recentBusinessSuccesses.push(success);
    if (this.recentBusinessSuccesses.length > ERROR_WINDOW) this.recentBusinessSuccesses.shift();
    this.consecutiveErrors = success ? 0 : this.consecutiveErrors + 1;
    if (success) this.errorWarningDelivered = false;
    const { remaining, consecutiveErrors } = this;
    const atBudgetThreshold = remaining === NOTICE_REMAINING;
    const atErrorThreshold = consecutiveErrors === ERROR_WINDOW;
    if ((atBudgetThreshold || atErrorThreshold) && remaining <= NOTICE_REMAINING && consecutiveErrors >= ERROR_WINDOW) {
      this.errorWarningDelivered = true;
      return `[Harness Notice] Remaining tool calls: ${remaining}. Consecutive tool errors: ${consecutiveErrors}/20 (run will force-pause at 20). Budget renewal is currently LOCKED because the last 10 tool calls all failed. Do not call the renewal tool yet—change approach and get at least 1 real tool call to succeed first to unlock renewal, or stop and report the blocker to the user.`;
    }
    if (atErrorThreshold) {
      this.errorWarningDelivered = true;
      return '[Harness Notice] Consecutive tool errors: 10/20. Change approach now. The run will force-pause at 20 consecutive errors.';
    }
    if (atBudgetThreshold && !this.renewalLimitReached) {
      return '[Harness Notice] Remaining tool calls: 10. If the task is unfinished, call the built-in MCP tool `renew_tool_budget` to add 64 tool calls.';
    }
    return null;
  }

  renew({ valid, received }) {
    let reason;
    let output;
    if (!valid) {
      reason = 'invalid_arguments';
      output = 'invalid tool arguments for renew_tool_budget: expected {}. Received top-level keys and types: '
        + received + '. Call `renew_tool_budget` with {}, or use `' + RENEWAL_COMMAND + '` through bash.';
    } else if (this.renewalLimitReached) {
      reason = 'renewal_limit_reached';
      output = 'Budget renewal denied: the user-configured limit of ' + this.maxRenewals + ' renewals has been reached.';
    } else if (this.recentBusinessSuccesses.length === ERROR_WINDOW && !this.recentBusinessSuccesses.includes(true)) {
      reason = 'consecutive_errors';
      output = 'Budget renewal denied: the last 10 business tool calls all failed. Change approach and get a business tool call to succeed before retrying.';
    } else {
      this.remaining += RENEWAL_INCREMENT;
      this.renewalsUsed++;
      this.consecutiveRenewalDenials = 0;
      reason = 'approved';
      output = `Budget renewed by ${RENEWAL_INCREMENT} tool calls. Remaining tool calls: ${this.remaining}.`;
    }
    const approved = reason === 'approved';
    if (!approved) this.consecutiveRenewalDenials++;
    return { approved, reason, addedToolCalls: approved ? RENEWAL_INCREMENT : 0, output };
  }
}
