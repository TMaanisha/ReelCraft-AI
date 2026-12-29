import { NextRequest, NextResponse } from 'next/server';

const FIXED_SEED = 42;
const MODELS = ['flux', 'turbo'];

async function fetchAiJpeg(prompt: string, seed: number, attempt = 0): Promise<string> {
  const encoded = encodeURIComponent(prompt.slice(0, 420));
  const base = ['https:/', 'image.pollinations.ai', 'prompt', encoded].join('/');
  const model = MODELS[attempt % MODELS.length];
  const url = `${base}?width=1280&height=720&seed=${seed}&nologo=true&model=${model}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 22000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    clearTimeout(timer);

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('jpeg') && !ct.includes('jpg') && !ct.includes('png')) {
      throw new Error(`Non-image: ${ct}`);
    }

    const buf = await res.arrayBuffer();
    if (buf.byteLength < 25000) throw new Error('Rate-limit banner image');
    return `data:image/jpeg;base64,${Buffer.from(buf).toString('base64')}`;
  } catch (e) {
    clearTimeout(timer);
    if (attempt < 2) {
      await new Promise(r => setTimeout(r, 11000));
      return fetchAiJpeg(prompt, seed, attempt + 1);
    }
    throw e;
  }
}

export async function POST(req: NextRequest) {
  try {
    const { scenes, character_consistency_anchor } = await req.json();
    const results = [];

    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i];
      const finalPrompt = [
        scene.image_prompt,
        character_consistency_anchor ? `Character: ${character_consistency_anchor}` : '',
        'photorealistic, 8K, cinematic lighting, film still',
      ].filter(Boolean).join(', ');

      try {
        const dataUrl = await fetchAiJpeg(finalPrompt, FIXED_SEED + scene.scene_number, 0);
        results.push({
          scene_number: scene.scene_number,
          title: scene.title,
          data_url: dataUrl,
          prompt_used: finalPrompt,
          status: 'success',
        });
      } catch (err: any) {
        console.error(`[Image Error Scene ${scene.scene_number}]`, err.message);
        results.push({
          scene_number: scene.scene_number,
          title: scene.title,
          data_url: null,
          prompt_used: finalPrompt,
          status: 'failed',
          error: err.message,
        });
      }

      if (i < scenes.length - 1) {
        await new Promise(r => setTimeout(r, 10000));
      }
    }

    return NextResponse.json({ success: true, images: results });

  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
