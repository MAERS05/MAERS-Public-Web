/** 在采用 Google Books 资料的界面展示来源标识。 */

import { ProxyImage } from '@/components/proxy-image'

export function GoogleBooksAttribution() {
  return <ProxyImage src="https://maps.gstatic.com/mapfiles/api-3/images/powered-by-google-on-white3.png"
    width={120} height={14} alt="Powered by Google" className="block" referrerPolicy="no-referrer" />
}
