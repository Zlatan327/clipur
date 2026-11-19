async function resolveTwitchClip(slug: string) {
  const query = {
    query: `query {
      clip(slug: "${slug}") {
        id
        title
        durationSeconds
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
}

resolveTwitchClip('AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk').catch(console.error);
