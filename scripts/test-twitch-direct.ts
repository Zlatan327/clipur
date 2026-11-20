async function testClipToken(slug: string): Promise<void> {
  const query = {
    query: `query {
      clip(slug: "${slug}") {
        id
        title
        durationSeconds
        playbackAccessToken(params: { platform: "web", playerType: "site" }) {
          signature
          value
        }
        videoQualities {
          frameRate
          quality
          sourceURL
        }
      }
    }`,
  };

  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: {
      'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(query),
  });

  const data = await res.json();
  console.log(JSON.stringify(data, null, 2));

  if (data.data?.clip) {
    const clip = data.data.clip;
    const token = clip.playbackAccessToken;
    const quality720 =
      clip.videoQualities.find((q: any) => q.quality === '720') || clip.videoQualities[0];
    const streamUrl =
      quality720.sourceURL +
      '?sig=' +
      token.signature +
      '&token=' +
      encodeURIComponent(token.value);
    console.log('\nTesting direct stream fetch from:', streamUrl);
    const streamRes = await fetch(streamUrl);
    console.log('Stream HTTP Status:', streamRes.status);
    console.log('Stream Content-Type:', streamRes.headers.get('content-type'));
    console.log('Stream Content-Length:', streamRes.headers.get('content-length'));
  }
}

testClipToken('AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk').catch(console.error);
