export const runtime = 'edge';
import ApodListClient from '@/components/ApodListClient';
import { adminDb } from '@/lib/firebaseAdmin';
import { fetchJsonFromR2 } from '@/lib/r2Client';
import { queryD1 } from '@/lib/d1Client';
import JsonLd from '@/components/JsonLd';
import { generateBreadcrumbSchema } from '@/lib/seoSchemas';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Galeri Foto Antariksa Harian NASA - Meteorit Indonesia',
  description: 'Jelajahi keindahan semesta raya melalui koleksi kurasi harian NASA Astronomy Picture of the Day (APOD), lengkap dengan penjelasan sains berbahasa Indonesia.',
  keywords: ['galeri foto antariksa', 'nasa apod indonesia', 'astronomy picture of the day', 'gambar alam semesta', 'keindahan nebula', 'foto bintang', 'kosmos harian'],
};

interface ApodEntry {
  id: string;
  title: {
    en: string;
    id: string;
  };
  explanation: {
    en: string;
    id: string;
  };
  image_url: string;
  copyright: string;
}

export default async function ApodPage() {
  let apods: ApodEntry[] = [];

  // 1. Prioritas: Cloudflare D1 (selalu real-time, bebas CDN cache)
  try {
    const d1Res = await queryD1('SELECT id, date, title, explanation, image_url, copyright FROM apod_history ORDER BY id DESC LIMIT 120');
    if (d1Res?.results?.length) {
      apods = d1Res.results.map((r: any) => ({
        id: r.id,
        title: typeof r.title === 'string' && r.title.startsWith('{') ? JSON.parse(r.title) : { en: r.title, id: r.title },
        explanation: typeof r.explanation === 'string' && r.explanation.startsWith('{') ? JSON.parse(r.explanation) : { en: r.explanation, id: r.explanation },
        image_url: r.image_url,
        copyright: r.copyright || 'NASA Public Domain'
      }));
    }
  } catch (err) {
    console.warn("[APOD List] Gagal mengambil riwayat APOD dari D1, mencoba R2...", err);
  }

  // 2. Fallback / Merge dari R2 (noStore agar tidak tertahan CDN cache)
  if (apods.length === 0) {
    try {
      const r2Data = await fetchJsonFromR2<ApodEntry[]>('data/encyclopedia/history.json', { noStore: true });
      if (Array.isArray(r2Data) && r2Data.length > 0) {
        apods = r2Data;
      }
    } catch (err) {
      console.error("Gagal mengambil riwayat APOD dari R2:", err);
    }
  }

  // Fallback default item jika database kosong (misal: saat inisialisasi awal)
  if (apods.length === 0) {
    apods.push({
      id: new Date().toISOString().split('T')[0],
      title: {
        en: "Meteor Shower over Indonesia",
        id: "Hujan Meteor di Langit Indonesia"
      },
      explanation: {
        en: "A beautiful display of shooting stars captured in the night skies of Indonesia, highlighting celestial beauty.",
        id: "Tampilan indah bintang jatuh yang ditangkap di langit malam Indonesia, menyoroti keindahan benda angkasa luar biasa."
      },
      image_url: "https://placehold.co/800x500/020617/f59e0b?text=Hujan+Meteor",
      copyright: "Kolektor Astronomi"
    });
  }

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Beranda', url: '/' },
    { name: 'APOD (Foto Antariksa)', url: '/apod' },
  ]);

  const itemListSchema = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'Galeri Foto Antariksa Harian NASA (APOD)',
    itemListElement: apods.slice(0, 15).map((apod, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: apod.title.id || apod.title.en,
      url: `https://www.meteorit.my.id/apod/${apod.id}`,
    })),
  };

  return (
    <>
      <JsonLd schema={[breadcrumbSchema, itemListSchema]} />
      <ApodListClient initialApods={apods} />
    </>
  );
}
