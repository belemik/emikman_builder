import { useRef, useState } from 'react';

// SHA-256 of the private catalog's byte-exact button projection. Keep the
// projection outside Git and public assets. No request or persistent storage.
const projectionDigest = 'd186a5fc51e7c29a6b466c16e477b6d3cd7b7abd16f622c0fd590e557a438540';
type Geometry = { frame: string; label: string[] };

export function useBoardCatalogSample() {
  const [geometry, setGeometry] = useState<Geometry | null>(null);
  const [message, setMessage] = useState('');
  const intent = useRef(0);

  async function selectFile(file: File) {
    const current = ++intent.current;
    setGeometry(null);
    setMessage('Проверка образца…');
    try {
      if (file.size > 16 * 1024) throw Error();
      const bytes = await file.arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      if (hex !== projectionDigest) throw Error();
      // The pinned bytes identify one known schema, source revision and node.
      const { frame, label }: Geometry = JSON.parse(new TextDecoder().decode(bytes));
      if (intent.current === current) {
        setGeometry({ frame, label });
        setMessage('Приватный образец подключён.');
      }
    } catch {
      if (intent.current === current) setMessage('Не удалось проверить файл. Выберите экспорт Button 15:17377 из закреплённого каталога.');
    }
  }

  function disconnect() {
    intent.current++;
    setGeometry(null);
    setMessage('Образец отключён.');
  }
  return { geometry, message, selectFile, disconnect };
}

export type BoardCatalogSample = ReturnType<typeof useBoardCatalogSample>;
