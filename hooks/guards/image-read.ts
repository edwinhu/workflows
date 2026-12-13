// PreToolUse(Read): allow Read on an image of at most 2 MB; deny a larger or unstat-able one and redirect to look-at.
//
// The case trap: the extension test lowercases `file_path`, but the deny echoes the ORIGINAL value
// into `--file`. Reusing the lowered string is invisible until a `.PNG` payload arrives.
import type { Guard } from './core.ts'

const IMAGE_EXTENSIONS = [
  '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif',
  '.gif', '.bmp', '.tiff', '.tif', '.ico',
]

const MAX_IMAGE_BYTES = 2 * 1024 * 1024

export const imageReadGuard: Guard = async (payload, io) => {
  const toolName = String(payload?.tool_name ?? '')
  const toolInput = (payload?.tool_input ?? {}) as Record<string, unknown>
  if (toolName !== 'Read') return {}

  // look_at.sh sets this in the child it spawns. That child's whole job is to Read the image, and
  // denying it would point it back at look_at.sh, which spawns another child: unbounded recursion.
  if (io.env('LOOK_AT_NESTED')) return {}

  const rawFilePath = (toolInput.file_path ?? '') as string
  const filePath = rawFilePath.toLowerCase()
  if (!filePath) return {}
  if (!IMAGE_EXTENSIONS.some(ext => filePath.endsWith(ext))) return {}

  const s = await io.stat(rawFilePath)
  const size = s && s.kind === 'file' ? s.size : null
  if (size !== null && size <= MAX_IMAGE_BYTES) return {}

  const lookAtScript = `${io.pluginRoot}/skills/look-at/scripts/look_at.sh`
  const deny =
    'Read is allowed on images of at most 2 MB; this one is over that limit or could not be checked.\n\n' +
    'Use the look-at skill to extract the information you need from it:\n\n' +
    '```bash\n' +
    `${lookAtScript} \\\n` +
    `    --file "${rawFilePath}" \\\n` +
    '    --goal "Describe what is in this image"\n' +
    '```\n\n' +
    'Set Bash description to: look-at: [your goal]'
  // An unstat-able path keeps the message above byte for byte (tests/golden/image-read-guard.json).
  if (size === null) return { deny }
  return {
    deny: deny + `\nThis image is ${size} bytes; Read is allowed only on an image of at most 2 MB (${MAX_IMAGE_BYTES} bytes).`,
  }
}
