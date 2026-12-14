# timeouttestdata

> A GitHub App built with [Probot](https://github.com/probot/probot) for Timeout Test Data - Veracode Github app in probot framework

## Setup

```sh
# Install dependencies
npm install

# Run the bot
npm start
```

## Docker - Test

```sh
# 1. Build container
docker build -t timeouttestdata .

# 2. Start container
#For new Github application 
docker run -dp 127.0.0.1:3000:3000 timeouttestdata

#For existing Github application 
docker run -e APP_ID=<app-id> -e WEBHOOK_SECRET=<webhook-secret> -e GITHUB_CLIENT_ID=<github-client-id> -e GITHUB_CLIENT_SECRET=<github-client-secret> -e PRIVATE_KEY=<pem-value> -dp 127.0.0.1:3000:3000 timeouttestdata
```

## Local run of external components like DB with docker-compose

* See `DOCKER-COMPOSE-SETUP.md` file.
* See onboarding page at https://veracode.atlassian.net/wiki/x/EoCM-g or search in Confluence for `Veracode GitHub Repo Dev Onboarding`.

## Contributing

If you have suggestions for how timeouttestdata could be improved, or want to report a bug, open an issue! We'd love all and any contributions.

For more, check out the [Contributing Guide](CONTRIBUTING.md).

## License

[ISC](LICENSE) © 2023 Shailesh Hande
