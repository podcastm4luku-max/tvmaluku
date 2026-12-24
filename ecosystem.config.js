module.exports = {
  apps: [
    {
      name: 'tv-maluku-online',
      script: 'server.js',
      node_args: '--no-warnings',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
        RTMP_PORT: 1935,
        DISABLE_AUTO_TUNNEL: '1',
        PUBLIC_BASE_URL: 'https://tv.maluku.detikambon.com'
      }
    }
  ]
};
