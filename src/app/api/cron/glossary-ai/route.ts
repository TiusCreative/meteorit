export const runtime = 'edge';
import { NextResponse } from 'next/server';
import { isValidCronRequest } from '@/lib/cronAuth';
import { shouldSkipExternalFetch } from '@/lib/cronSafety';
import { uploadToR2, fetchJsonFromR2 } from '@/lib/r2Client';
import { queryD1 } from '@/lib/d1Client';
import { convertToWebp } from '@/lib/imageConverter';
import { sendBroadcastNotification } from '@/lib/notifications';

export const dynamic = 'force-dynamic';

const R2_PUBLIC = 'https://cdn.meteorit.my.id';

/** Daftar istilah baru yang akan diterbitkan satu per satu setiap 4 hari */
const NEW_TERMS_QUEUE = [
  {
    id: 'bmkg-angin-muson',
    category: 'BMKG',
    key: 'angin-muson',
    term_id: 'Angin Muson',
    term_en: 'Monsoon Wind',
    definition_id: 'Angin musiman yang bertiup secara periodik, berubah arah setiap setengah tahun dan membawa perubahan curah hujan di Asia Tenggara.',
    example_id: 'Contoh: angin muson barat membawa musim hujan ke Indonesia.',
    prompt: 'monsoon wind over tropical ocean, dramatic storm clouds, Southeast Asia landscape, atmospheric science illustration, high detail',
  },
  {
    id: 'nasa-black-hole',
    category: 'NASA',
    key: 'black-hole',
    term_id: 'Lubang Hitam',
    term_en: 'Black Hole',
    definition_id: 'Wilayah ruang-waktu tempat gravitasi sangat kuat sehingga tidak ada apapun, termasuk cahaya, yang dapat lolos darinya.',
    example_id: 'Contoh: lubang hitam supermasif berada di pusat galaksi Bima Sakti.',
    prompt: 'black hole accretion disk glowing orange event horizon in deep space, NASA astronomy art, ultra detailed, cinematic',
  },
  {
    id: 'bmkg-siklon-tropis',
    category: 'BMKG',
    key: 'siklon-tropis',
    term_id: 'Siklon Tropis',
    term_en: 'Tropical Cyclone',
    definition_id: 'Sistem cuaca bertekanan rendah yang terbentuk di lautan tropis dengan angin kencang berputar dan curah hujan lebat.',
    example_id: 'Contoh: siklon tropis dapat menyebabkan banjir besar di wilayah pesisir.',
    prompt: 'tropical cyclone satellite view from above ocean, eye of the storm, blue ocean spiral clouds, weather science',
  },
  {
    id: 'nasa-nebula',
    category: 'NASA',
    key: 'nebula',
    term_id: 'Nebula',
    term_en: 'Nebula',
    definition_id: 'Awan gas dan debu antarbintang yang merupakan tempat lahirnya bintang-bintang baru.',
    example_id: 'Contoh: Nebula Orion adalah salah satu nursery bintang terdekat dari Bumi.',
    prompt: 'colorful nebula star-forming region in deep space, Hubble telescope style, vibrant purple blue orange colors, ultra detailed',
  },
  {
    id: 'bmkg-inversi-suhu',
    category: 'BMKG',
    key: 'inversi-suhu',
    term_id: 'Inversi Suhu',
    term_en: 'Temperature Inversion',
    definition_id: 'Kondisi atmosfer saat lapisan udara hangat berada di atas lapisan udara dingin, menghambat sirkulasi vertikal dan menjebak polutan.',
    example_id: 'Contoh: inversi suhu menyebabkan smog tebal di lembah pegunungan.',
    prompt: 'temperature inversion smog layer over city valley surrounded by mountains, atmospheric science illustration, morning light',
  },
  {
    id: 'nasa-pulsar',
    category: 'NASA',
    key: 'pulsar',
    term_id: 'Pulsar',
    term_en: 'Pulsar',
    definition_id: 'Bintang neutron yang berputar sangat cepat dan memancarkan berkas radiasi elektromagnetik secara periodik seperti mercusuar kosmik.',
    example_id: 'Contoh: pulsar pertama ditemukan pada 1967 oleh Jocelyn Bell Burnell.',
    prompt: 'pulsar neutron star rotating emitting beams of radiation in space, cosmic lighthouse, artistic NASA illustration, deep space',
  },
  {
    id: 'bmkg-potensi-banjir',
    category: 'BMKG',
    key: 'potensi-banjir',
    term_id: 'Potensi Banjir',
    term_en: 'Flood Potential',
    definition_id: 'Prakiraan kemungkinan terjadinya banjir di suatu wilayah berdasarkan curah hujan, kondisi DAS, dan kejenuhan tanah.',
    example_id: 'Contoh: BMKG mengeluarkan peringatan potensi banjir untuk wilayah Jabodetabek.',
    prompt: 'flood warning tropical river overflowing village, dramatic aerial view, Indonesia landscape, rainy season, weather alert',
  },
  {
    id: 'nasa-dark-matter',
    category: 'NASA',
    key: 'dark-matter',
    term_id: 'Materi Gelap',
    term_en: 'Dark Matter',
    definition_id: 'Materi hipotetis yang tidak memancarkan atau menyerap cahaya namun diperkirakan membentuk sekitar 27% dari total massa-energi alam semesta.',
    example_id: 'Contoh: keberadaan materi gelap disimpulkan dari kurva rotasi galaksi yang anomali.',
    prompt: 'dark matter cosmic web simulation, galaxy clusters connected by invisible filaments, blue visualization, deep space science art',
  },
];

/** Ambil istilah berikutnya berdasarkan giliran dari D1 */
async function getNextTerm() {
  try {
    const res = await queryD1('SELECT value FROM system_state WHERE key = ? LIMIT 1', ['glossary-ai-queue-index']);
    const currentIndex = parseInt(res?.results?.[0]?.value || '0', 10);
    const term = NEW_TERMS_QUEUE[currentIndex % NEW_TERMS_QUEUE.length];
    const nextIndex = (currentIndex + 1) % NEW_TERMS_QUEUE.length;
    const nowIso = new Date().toISOString();
    await queryD1('INSERT OR REPLACE INTO system_state (key, value, updated_at) VALUES (?, ?, ?)', [
      'glossary-ai-queue-index',
      String(nextIndex),
      nowIso,
    ]);
    return term;
  } catch {
    return NEW_TERMS_QUEUE[0];
  }
}

/** Generate gambar AI via Cloudflare Workers AI REST API (FLUX) → WebP 80% */
async function generateAndConvertImage(prompt: string): Promise<{ buffer: Buffer; contentType: string; ext: string }> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '5f29e48300ae379ebe15c20185d15ac8';
  const aiToken = process.env.CLOUDFLARE_AI_TOKEN || process.env.CLOUDFLARE_API_TOKEN || '';
  const model = '@cf/black-forest-labs/flux-1-schnell';

  const aiRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt: `${prompt}, realistic space science illustration` }),
      signal: AbortSignal.timeout(30000),
    }
  );

  if (!aiRes.ok) {
    const errText = await aiRes.text().catch(() => '');
    throw new Error(`Workers AI error ${aiRes.status}: ${errText.slice(0, 200)}`);
  }

  const contentType = aiRes.headers.get('content-type') || '';
  let imgBuffer: Buffer;

  if (contentType.includes('application/json')) {
    const json: any = await aiRes.json();
    if (json?.result?.image) {
      imgBuffer = Buffer.from(json.result.image, 'base64');
    } else {
      throw new Error('Workers AI FLUX JSON did not contain result.image');
    }
  } else {
    imgBuffer = Buffer.from(await aiRes.arrayBuffer());
  }

  // Konversi ke WebP kualitas 80%
  const converted = await convertToWebp(imgBuffer, 80);
  return {
    buffer: converted.buffer,
    contentType: converted.contentType,
    ext: converted.ext,
  };
}

/** Kirim notifikasi Telegram */
async function sendTelegramNotification(message: string) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: 'HTML' }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Telegram notification is best-effort
  }
}

export async function GET(request: Request) {
  if (!isValidCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Cooldown check: 4 hari = 4 * 24 * 60 * 60 * 1000 ms
  const cooldownMs = 4 * 24 * 60 * 60 * 1000;
  const cooldown = await shouldSkipExternalFetch('glossary-ai', cooldownMs);
  if (cooldown.skip) {
    return NextResponse.json({
      skipped: true,
      reason: 'Cooldown aktif (4 hari)',
      lastRunAt: cooldown.lastRunAt,
      nextAllowedAt: cooldown.nextAllowedAt,
    });
  }

  try {
    // 1. Ambil daftar ID yang sudah ada di D1 agar tidak duplikat
    const allExistingRes = await queryD1('SELECT id FROM glossary_terms');
    const existingIds = new Set((allExistingRes?.results || []).map((r: any) => String(r.id)));

    // 2. Cari dari queue statis dulu, jika semua sudah terbit, generate istilah baru via AI
    let term = NEW_TERMS_QUEUE.find((t) => !existingIds.has(t.id));

    if (!term) {
      const { generateWithAI, parseAIJson } = await import('@/lib/aiProvider');
      const existingListStr = Array.from(existingIds).slice(0, 60).join(', ');
      const aiRes = await generateWithAI({
        messages: [
          {
            role: 'system',
            content: 'Anda adalah kurator kamus sains astronomi (NASA) dan meteorologi (BMKG). Kembalikan HANYA JSON murni.',
          },
          {
            role: 'user',
            content: `Buat 1 istilah sains astronomi atau meteorologi/kebencanaan yang belum ada di daftar berikut: [${existingListStr}].
Format JSON wajib:
{
  "category": "NASA" atau "BMKG",
  "key": "slug-huruf-kecil-tanpa-spasi",
  "term_id": "Nama Istilah Bahasa Indonesia",
  "term_en": "English Term Name",
  "definition_id": "Definisi ilmiah ringkas 1-2 kalimat dalam Bahasa Indonesia.",
  "example_id": "Contoh: kalimat contoh penggunaan dalam konteks Indonesia.",
  "prompt": "detailed English image prompt for scientific illustration"
}`,
          },
        ],
        temperature: 0.7,
        responseFormatJson: true,
        maxAttempts: 4,
      });
      const parsedAi = parseAIJson(aiRes.content);
      const cat = parsedAi.category === 'BMKG' ? 'BMKG' : 'NASA';
      const cleanKey = String(parsedAi.key || `term-${Date.now()}`)
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      const candidateId = `${cat.toLowerCase()}-${cleanKey}`;
      if (!parsedAi.term_id || !parsedAi.definition_id || existingIds.has(candidateId)) {
        return NextResponse.json({
          skipped: true,
          reason: `Istilah AI "${candidateId}" tidak valid atau sudah ada.`,
        });
      }
      term = {
        id: candidateId,
        category: cat,
        key: cleanKey,
        term_id: String(parsedAi.term_id),
        term_en: String(parsedAi.term_en || parsedAi.term_id),
        definition_id: String(parsedAi.definition_id),
        example_id: String(parsedAi.example_id || `Contoh: ${parsedAi.term_id} dipelajari dalam ilmu kebumian dan antariksa.`),
        prompt: String(parsedAi.prompt || `${parsedAi.term_en || parsedAi.term_id}, scientific illustration, high detail`),
      };
    }

    // 3. Generate gambar AI → konversi ke WebP 80%
    const { buffer, contentType, ext } = await generateAndConvertImage(term.prompt);
    const r2Key = `data/glossary/images/${term.category.toLowerCase()}-${term.key}.${ext}`;

    // 4. Upload ke R2
    const imageUrl = await uploadToR2(r2Key, Buffer.from(buffer), contentType);
    const publicImageUrl = `${R2_PUBLIC}/${r2Key}`;

    // 5. Buat objek GlossaryTerm lengkap
    const now = new Date().toISOString();
    const formattedDate = new Date(now).toLocaleDateString('id-ID', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Jakarta',
    });
    const newTerm = {
      id: term.id,
      category: term.category,
      term: {
        id: term.term_id,
        en: term.term_en,
        ms: term.term_id,
        zh: term.term_id,
        ja: term.term_id,
        ru: term.term_en,
        fr: term.term_en,
      },
      definition: {
        id: term.definition_id,
        en: term.definition_id,
        ms: term.definition_id,
        zh: term.definition_id,
        ja: term.definition_id,
        ru: term.definition_id,
        fr: term.definition_id,
      },
      example: {
        id: term.example_id,
        en: term.example_id.replace('Contoh:', 'Example:'),
        ms: term.example_id,
        zh: term.example_id.replace('Contoh:', '示例:'),
        ja: term.example_id.replace('Contoh:', '例:'),
        ru: term.example_id,
        fr: term.example_id.replace('Contoh:', 'Exemple:'),
      },
      image: publicImageUrl,
      source: term.category === 'BMKG' ? 'BMKG public weather, climate, earthquake terminology' : 'NASA public astronomy and spaceflight terminology',
      updatedAt: now,
      publishedAt: now,
      date: formattedDate,
      aiGenerated: true,
    };

    // 6. Sync ke D1 glossary_terms
    await queryD1(
      'INSERT OR REPLACE INTO glossary_terms (id, term, definition, translations) VALUES (?, ?, ?, ?)',
      [newTerm.id, newTerm.term.id, newTerm.definition.id, JSON.stringify(newTerm)]
    );

    // 7. Update terms.json di R2 (merge seed + existing R2 + D1 agar tidak pernah hilang)
    try {
      const { getGlossarySeed } = await import('@/lib/glossaryData');
      const existing = await fetchJsonFromR2<{ id: string }[]>('data/glossary/terms.json', { noStore: true });
      const baseList = Array.isArray(existing) && existing.length > 0 ? existing : getGlossarySeed();
      const map = new Map<string, any>();
      for (const t of baseList) {
        if (t?.id) map.set(t.id, t);
      }
      // Merge semua AI/custom terms dari D1 juga
      try {
        const d1All = await queryD1('SELECT id, translations FROM glossary_terms');
        for (const r of (d1All?.results || []) as any[]) {
          if (r?.translations) {
            const parsed = JSON.parse(r.translations);
            if (parsed?.id && (!map.has(parsed.id) || parsed.aiGenerated)) {
              map.set(parsed.id, parsed);
            }
          }
        }
      } catch {}
      map.set(newTerm.id, newTerm);
      await uploadToR2('data/glossary/terms.json', JSON.stringify(Array.from(map.values()), null, 2), 'application/json');
    } catch (r2JsonErr) {
      console.warn('[Glossary AI Cron] Gagal update terms.json di R2:', r2JsonErr);
    }

    // 8. Kirim notifikasi ke semua platform (Telegram, Facebook, Discord, Bluesky, Mastodon, Web Push)
    const shortDefinition = newTerm.definition.id.length > 200
      ? newTerm.definition.id.substring(0, 197) + '...'
      : newTerm.definition.id;
    const termSlug = newTerm.id.replace(/^glossary-/, '');
    await sendBroadcastNotification({
      title: `📚 Istilah Baru: ${newTerm.term.id}`,
      body: `${shortDefinition}\n\nKategori: ${newTerm.category}`,
      telegramHtml:
        `🌌 <b>Istilah Glosarium Baru Terbit!</b>\n\n` +
        `📚 <b>${newTerm.term.id}</b> (${newTerm.term.en})\n` +
        `🏷️ Kategori: ${newTerm.category}\n` +
        `📖 ${newTerm.definition.id}\n\n` +
        `🕐 Waktu: ${now}\n` +
        `🔗 https://meteorit.my.id/glossarium/${termSlug}`,
      link: `/glossarium/${termSlug}`,
      imageUrl: publicImageUrl,
    });

    return NextResponse.json({
      success: true,
      termId: newTerm.id,
      termName: newTerm.term.id,
      imageUrl: publicImageUrl,
      r2Key,
      contentType,
      message: `Istilah glosarium baru "${newTerm.term.id}" berhasil diterbitkan dengan gambar AI WebP.`,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    console.error('[Glossary AI Cron] Error:', errMsg);
    return NextResponse.json(
      { error: 'Gagal menerbitkan istilah glosarium baru.', details: errMsg },
      { status: 500 }
    );
  }
}

