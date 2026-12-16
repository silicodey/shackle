// The Electron app and standalone server ship independently. Keep their assets local.
import { copyFileSync } from 'node:fs';

for (const dir of ['host/assets', 'server/public']) {
  for (const asset of ['inter.woff2', 'inter-license.txt', 'lucide-license.txt']) {
    copyFileSync('site/vendor/' + asset, dir + '/' + asset);
  }
  for (const asset of ['earth.webp', 'stars.svg']) {
    copyFileSync('site/' + asset, dir + '/' + asset);
  }
}
copyFileSync('server/public/ui.css', 'host/assets/ui.css');
