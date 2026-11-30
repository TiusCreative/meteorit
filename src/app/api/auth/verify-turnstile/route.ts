export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';

const EXPECTED_ACTION = 'admin_login';

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const token = body?.token ?? body?.['cf-turnstile-response'];

    const secret = process.env.TURNSTILE_SECRET || '';
    const rawHostnames = process.env.TURNSTILE_HOSTNAMES || 'meteorit.my.id,www.meteorit.my.id';
    const expectedHostnames = new Set(
      rawHostnames
        .split(',')
        .map((h) => h.trim())
        .filter(Boolean)
    );

    if (
      !secret ||
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > 2048 ||
      expectedHostnames.size === 0
    ) {
      return NextResponse.json(
        { success: false, error: 'Verifikasi Turnstile tidak valid.' },
        { status: 403 }
      );
    }

    const clientIp =
      request.headers.get('cf-connecting-ip') ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      '';

    const formParams = new URLSearchParams({
      secret,
      response: token,
    });
    if (clientIp) {
      formParams.set('remoteip', clientIp);
    }

    let result: any;
    try {
      const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(10_000),
        body: formParams,
      });
      if (!verifyRes.ok) {
        return NextResponse.json(
          { success: false, error: 'Gagal menghubungi layanan Turnstile.' },
          { status: 403 }
        );
      }
      result = await verifyRes.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Timeout saat verifikasi Turnstile.' },
        { status: 403 }
      );
    }

    if (
      !result?.success ||
      result?.action !== EXPECTED_ACTION ||
      !expectedHostnames.has(result?.hostname)
    ) {
      return NextResponse.json(
        { success: false, error: 'Verifikasi keamanan Turnstile gagal.' },
        { status: 403 }
      );
    }

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json(
      { success: false, error: 'Permintaan tidak valid.' },
      { status: 400 }
    );
  }
}
