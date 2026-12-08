/**
 * What agy 1.5 records when Google refuses a prompt until the account is verified, shaped as recorded from a real
 * session (December 2026): the error step's text after its protobuf framing ("Verification Required", the status line,
 * then the HTTP response with Google's JSON body, pretty-printed, and a compact copy cut short). The sign-in token and
 * trace ids are replaced; the reply agy sent over ACP for the same prompt was only {@link AGY_VERIFICATION_REPLY}.
 */
export const VERIFY_URL = 'https://accounts.google.com/v3/signin/continue?plt=TEST-token_0123456789&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser'

/** The reply agy sends as its answer, with a normal `end_turn`. */
export const AGY_VERIFICATION_REPLY = '⚠ Verification Required'

const jsonUrl = VERIFY_URL.replaceAll('&', '\\u0026')

export const AGY_VERIFICATION_ERROR_TEXT = [
  'Verification Required\u0012>PERMISSION_DENIED (code 403): Verify your account to continue.\u001a\u0010HTTP 403 Forbidden',
  'Sherlog: ',
  'TraceID: 0x0000000000000001',
  'Headers: {"Content-Type":["text/event-stream"],"Server":["ESF"],"X-Frame-Options":["SAMEORIGIN"]}',
  '',
  '{',
  '  "error": {',
  '    "code": 403,',
  '    "details": [',
  '      {',
  '        "@type": "type.googleapis.com/google.rpc.ErrorInfo",',
  '        "domain": "cloudcode-pa.googleapis.com",',
  '        "metadata": {',
  '          "validation_error_message": "Verify your account to continue.",',
  '          "validation_learn_more_url": "https://support.google.com/accounts?p=al_alert",',
  `          "validation_url": "${jsonUrl}",`,
  '          "validation_url_link_text": "Verify your account"',
  '        },',
  '        "reason": "VALIDATION_REQUIRED"',
  '      },',
  '      {',
  '        "@type": "type.googleapis.com/google.rpc.Help",',
  `        "links": [{ "description": "Verify your account", "url": "${jsonUrl}" }]`,
  '      }',
  '    ],',
  '    "message": "Verify your account to continue.",',
  '    "status": "PERMISSION_DENIED"',
  '  }',
  '}*\f{',
  '  "error": {',
  '    "code": 403,',
  '    "message": "Verify your account to continue.",'
].join('\n')
