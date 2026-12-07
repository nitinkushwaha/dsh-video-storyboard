/**
 * tools/probe.js - execute for `video_probe`.
 *
 * Reads only container headers, **never downloads**: probe's whole value is being cheap.
 * URLs go through probeUrl (parse only), local files through probeVideo (milliseconds).
 * Downloading 7 MB just to read the header would defeat the tool's purpose.
 */

import { probeVideo } from '../storyboard/probe.js';
import { formatProbe, formatRemoteProbe } from '../storyboard/format.js';
import { probeUrl } from '../storyboard/fetch.js';
import { isHttpUrl } from '../storyboard/url.js';

export async function execute(ctx, args) {
  if (!args?.input) throw new Error('input is required');
  const fetchOptions = { cookies: args.cookies, allowAnonymous: args.allowAnonymous === true };
  if (isHttpUrl(args.input)) {
    const remote = await probeUrl(args.input, fetchOptions);
    return { text: formatRemoteProbe(remote) };
  }
  const info = { ...(await probeVideo(args.input)), path: args.input };
  return { text: await formatProbe(info) };
}
