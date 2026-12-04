const express = require("express");
const eventHandler = require("./handlers/githubEventHandlers");
const logger = require('../src/utils/logging')
const appConfig = require("./app-config");
const { maskSensitiveData, decryptSensitiveFields} = require("./utils/util");
const { filterWebhookPayload } = require("./utils/webhookPayloadFilter");
const { connectDatabase } = require("./db");
const { configAppForHost, appExist, getHostByVeracodeOrgId, getOrganizations, storeCredentials, getConfigByHost,
    fetchAppDetailsByAuthCode, getStatusByOrganizationIds, setupOrganizationForScan, updateOrganizationsCredentials,
    fetchGithubOrganizations,
    executeManualScan, fetchAllRepositories, linkMarketplaceOrganizations, uninstallOrganizations, executeScheduledSecretsRemoval
} = require("./services/service");
const {HttpStatusCode} = require("axios");
const { AppStatus } = require("./constant");
const { getClaimsFromPrincipal, getPrincipalFromHeaders, sanitizeRequest, validatePrincipal} = require("./middlewares/authenticationService");
const probotManager = require("./services/probotManager");
const { validatePAT } = require("./services/githubService");
const expressApp = express();
const jsonParser = express.json();
expressApp.use((req, res, next) => {
    if (req.path === '/api/v1/event') {
        // Skip JSON parsing for this route
        return next();
    }
    // Apply default JSON parser for all other routes
    jsonParser(req, res, next);
});

// Middleware to extract and set x-conversation-id in logger context for all requests
expressApp.use((req, _, next) => {
    const conversationId = req.headers['x-conversation-id'] || '';
    req.conversationId = conversationId;
    logger.setConversationId(conversationId);
    next();
});

expressApp.use(sanitizeRequest);

let isReady = false;
(async () => {
    try {
        await connectDatabase();
        isReady = true;
        logger.info('Application is ready after successful database connection');
    } catch (error) {
        logger.error(`Fatal: Failed to connect to database during startup. Terminating application: ${error.message}`);
        process.exit(1);
    }
})();

// Smart garbage collection: only trigger when heap utilization exceeds 75% (reduces overhead)
if (global.gc) {
    setInterval(() => {
        try {
            const mem = process.memoryUsage();
            const heapUsed = mem.heapUsed;
            const heapTotal = mem.heapTotal;
            const heapUtilization = (heapUsed / heapTotal) * 100;

            if (heapUtilization > 75) {
                const before = process.memoryUsage();
                global.gc();
                const after = process.memoryUsage();
                const freed = Math.round((before.heapUsed - after.heapUsed) / 1024 / 1024);
                const heapUsedMB = Math.round(after.heapUsed / 1024 / 1024);
                const heapTotalMB = Math.round(after.heapTotal / 1024 / 1024);

                logger.info(`[GC] Forced garbage collection triggered (${heapUtilization.toFixed(1)}% utilization) - Freed: ${freed}MB | Heap: ${heapUsedMB}MB/${heapTotalMB}MB`);
            }
        } catch (err) {
            logger.error(`Error during garbage collection check: ${err.message}`);
        }
    }, 10 * 1000); // Check every 10 seconds (low overhead check)
} else {
    logger.warn(`[GC] Node.js running without --expose-gc flag. Smart garbage collection disabled. Consider restarting with: NODE_OPTIONS="--expose-gc"`);
}

// Scheduled secrets removal job
setInterval(async () => {
    try {
        const intervalInHours = (appConfig().deletionInterval / (1000 * 60 * 60)).toFixed(1);
        logger.info(`Executing the secret cleanup job every ${intervalInHours} hour(s).`);
        await executeScheduledSecretsRemoval();
    } catch (err) {
        logger.error(`Scheduled secret cleanup job failure: ${err.stack || err}`);
    }
}, appConfig().deletionInterval);

// Use raw body parser specifically for GitHub webhooks to allow signature verification.
// This is required because GitHub signs raw payloads, and Probot verifies them as-is.
expressApp.use("/api/v1/event", express.raw({ type: "*/*", limit: "50mb" }));
expressApp.post("/api/v1/event", async (req, res) => {
    const host = req.headers["x-github-enterprise-host"] || appConfig().github_hostName;
    const eventName = req.headers["x-github-event"];
    const eventId = req.headers["x-github-delivery"];

    // Memory before event processing
    const memBefore = process.memoryUsage();
    const heapBefore = Math.round(memBefore.heapUsed / 1024 / 1024);
    const heapMaxBefore = Math.round(memBefore.heapTotal / 1024 / 1024);
    const rssBefore = Math.round(memBefore.rss / 1024 / 1024);
    const externalBefore = Math.round(memBefore.external / 1024 / 1024);

    // Log payload size to track memory consumption
    const payloadSizeMB = req.body ? Math.round(req.body.length / (1024 * 1024)) : 0;
    const payloadWarning = payloadSizeMB > 24 ? `⚠️ LARGE PAYLOAD (${payloadSizeMB}MB) | ` : '';

    logger.info(
        `📥 Event Received: ${eventName} (ID: ${eventId}) from ${host} | ` +
        `${payloadWarning}` +
        `Heap: ${heapBefore}MB/${heapMaxBefore}MB | RSS: ${rssBefore}MB | External: ${externalBefore}MB`
    );

    let probotConfig = await getConfigByHost(host);

    decryptSensitiveFields(probotConfig.probotapp);

    if (!probotConfig)
        return res.status(HttpStatusCode.NotFound).send(`Unknown GitHub host: ${encodeURIComponent(host)}`);

    try {
        const probotOptions = {
            appId: probotConfig?.probotapp?.appId,
            privateKey: probotConfig?.probotapp?.privateKey,
            secret: probotConfig?.probotapp?.webhookSecret
        };

        if (host !== appConfig().github_hostName) {
            probotOptions.baseUrl = `https://${host}/api/v3`;
            probotOptions.host = host;
            probotOptions.port = 443;
        }

        // Use singleton Probot instance instead of creating new one per request
        let probot = probotManager.getInstance(host, probotOptions.appId);
        if (!probot) {
            logger.info(`Creating new Probot instance for host: ${host}`);
            probot = await probotManager.getOrCreateInstance(probotOptions, host);
            // Extract only essential headers needed by handlers - avoid passing full req.headers to prevent memory retention
            const essentialHeaders = {
                'x-github-enterprise-host': req.headers['x-github-enterprise-host'],
                'x-github-event': req.headers['x-github-event'],
                'x-github-delivery': req.headers['x-github-delivery'],
                'x-hub-signature-256': req.headers['x-hub-signature-256'],
                'x-conversation-id': req.headers['x-conversation-id']
            };
            await probot.load((app) => eventHandler(app, essentialHeaders));
            logger.info(`Loaded event handlers for new Probot instance: ${host}`);

            // Setup payload filtering to reduce memory footprint
            // Intercept webhook event emissions to filter payload before handlers receive it
            const originalEmit = probot.webhooks.emit;
            probot.webhooks.emit = function(eventName, context, ...args) {
                if (context && context.payload) {
                    context.payload = filterWebhookPayload(context.payload);
                }
                return originalEmit.call(this, eventName, context, ...args);
            };
        } else {
            logger.info(`Reusing existing Probot instance for host: ${host} (handlers already loaded)`);
        }

        // Create minimal eventPayload - only include fields needed for signature verification
        // Keep payload reference minimal: convert buffer to string ONLY for verification
        const eventPayload = {
            id: req.headers["x-github-delivery"],
            name: req.headers["x-github-event"],
            signature: req.headers["x-hub-signature-256"],
            payload: req.body.toString(), // GitHub requires raw payload for signature verification
            // Only include essential headers needed by Probot
            'x-github-event': req.headers["x-github-event"],
            'x-github-delivery': req.headers["x-github-delivery"],
            'x-hub-signature-256': req.headers["x-hub-signature-256"],
            'user-agent': req.headers["user-agent"],
            'x-github-hook-id': req.headers["x-github-hook-id"],
            'x-github-hook-installation-target-id': req.headers["x-github-hook-installation-target-id"],
            'x-github-hook-installation-target-type': req.headers["x-github-hook-installation-target-type"]
        };

        const processingStart = Date.now();
        try {
            await probot.webhooks.verifyAndReceive(eventPayload);
        } finally {
            // CRITICAL: Clear large payload immediately after verification
            // This allows the 50-100MB payload string to be garbage collected
            delete eventPayload.payload;
            // eventPayload variable goes out of scope and will be GC'd automatically
        }
        const processingDuration = Date.now() - processingStart;

        // Memory after event processing
        const memAfter = process.memoryUsage();
        const heapAfter = Math.round(memAfter.heapUsed / 1024 / 1024);
        const heapMaxAfter = Math.round(memAfter.heapTotal / 1024 / 1024);
        const rssAfter = Math.round(memAfter.rss / 1024 / 1024);
        const externalAfter = Math.round(memAfter.external / 1024 / 1024);
        const heapDelta = heapAfter - heapBefore;
        const rssDelta = rssAfter - rssBefore;

        logger.info(
            `✅ Event Completed: ${eventName} (ID: ${eventId}) from ${host} | ` +
            `Duration: ${processingDuration}ms | ` +
            `Heap: ${heapAfter}MB/${heapMaxAfter}MB (Δ ${heapDelta > 0 ? '+' : ''}${heapDelta}MB) | ` +
            `RSS: ${rssAfter}MB (Δ ${rssDelta > 0 ? '+' : ''}${rssDelta}MB) | ` +
            `External: ${externalAfter}MB`
        );

        res.status(HttpStatusCode.Ok).send(`${eventName} event has been processed successfully.`);
    } catch (error) {
        // Memory on error
        const memError = process.memoryUsage();
        const heapError = Math.round(memError.heapUsed / 1024 / 1024);
        const heapMaxError = Math.round(memError.heapTotal / 1024 / 1024);

        const errorStr = error.stack || error.message || error;
        logger.error(
            `❌ Event Failed: ${eventName} (ID: ${eventId}) from ${host} | ` +
            `Heap: ${heapError}MB/${heapMaxError}MB | ` +
            `Error: ${JSON.stringify(errorStr)}`
        );
        res.status(HttpStatusCode.InternalServerError).send(`Error processing ${encodeURIComponent(eventName)} event from analytics_host: ${encodeURIComponent(host)}`);
    }
});

expressApp.get('/health-check', (req, res) => {
    const healthcheck = {
        uptime: process.uptime(),
        message: 'OK',
        timestamp: Date.now()
    };
    try {
        res.status(HttpStatusCode.Ok).send(healthcheck);
    } catch (error) {
        healthcheck.message = error;
        res.status(HttpStatusCode.InternalServerError).send();
    }
});

expressApp.get('/', (req, res) => {
    return res.status(HttpStatusCode.Ok).send('Hello World');
});

expressApp.post('/api/v1/storeCredentials', validatePrincipal, async (req, res) => {

    const principal = getPrincipalFromHeaders(req.headers);
    const claims = await getClaimsFromPrincipal(principal);
    const veracodeOrganizationId = claims?.sub?.organizationId;
    const veracodeUserId = claims?.sub?.userId;
    const requestBody = req.body;

    if(!requestBody.hostName){
        logger.error(`hostName is required`);
        res.status(HttpStatusCode.Ok).send({status:HttpStatusCode.NotFound, message: "hostName is required" });
        return;
    }

    if(!requestBody.organizationId){
        logger.error(`organizationId is required`);
        res.status(HttpStatusCode.Ok).send({status:HttpStatusCode.NotFound, message: "organizationId is required" });
        return;
    }

    if(!requestBody.accessToken){
        logger.error(`PAT is required`);
        res.status(HttpStatusCode.Ok).send({status:HttpStatusCode.NotFound, message: "PAT is required" });
        return;
    }

    try {
        const requestData = { ...requestBody, veracodeOrganizationId , veracodeUserId }
        const maskedBody = maskSensitiveData(requestData);
        logger.info(`Received payload for the hostName ${requestBody.hostName} : ${JSON.stringify(maskedBody)}`);
        const uiResponse = await storeCredentials(requestData);
        res.status(HttpStatusCode.Ok).send(uiResponse)
    } catch (error) {
        const errorStr1 = error.stack || error.message || error;
        logger.error(`Failed to store credentials for host ${requestBody.hostName}: ${JSON.stringify(errorStr1)}`);
        res.status(HttpStatusCode.Ok).send({
            status: HttpStatusCode.InternalServerError,
            message: `Unexpected error in storing the credentials.`,
            error: error instanceof Error ? error.message : String(error),
        });
    }
});

expressApp.get('/api/v1/validate/:hostName', validatePrincipal, async (req, res) => {
    const { hostName } = req.params;
    logger.info(`Initiating process to verify app exist or not for ${hostName} host.`);

    try {
        if (!hostName) {
            return res.status(HttpStatusCode.Ok).send({
                status: HttpStatusCode.NotFound,
                message: "Missing required parameter 'hostName'",
            });
        }

        const response = await appExist(hostName);
        return res.status(HttpStatusCode.Ok).send(response);
    } catch (error) {
        const errorStr2 = error.stack || error.message || error;
        logger.error(`Error occurred while verifying app exist or not in ${hostName} host: ${JSON.stringify(errorStr2)}`);
        return res.status(HttpStatusCode.Ok).send({
            status: HttpStatusCode.InternalServerError,
            message: `Internal server error while checking app existence for ${hostName} host`,
            error: error instanceof Error ? error.message : String(error),
        });
    }
});

expressApp.get('/api/v1/hosts', validatePrincipal ,async (req, res) => {
    const principal = getPrincipalFromHeaders(req.headers);
    const claims = await getClaimsFromPrincipal(principal);
    const veracodeOrganizationId = claims?.sub?.organizationId;
    const veracodeUserId = claims?.sub?.userId;

    logger.info(`Processing request to retrieve hostnames for veracodeOrganizationId: ${veracodeOrganizationId}`);
    try {
        const response = await getHostByVeracodeOrgId(veracodeOrganizationId, veracodeUserId);
        return res.status(HttpStatusCode.Ok).send(response);
    } catch (error) {
        const errorStr3 = error.stack || error.message || error;
        logger.error(`Failed to retrieve hostnames for veracodeOrganizationId: ${veracodeOrganizationId}. Error: ${JSON.stringify(errorStr3)}`, error);
        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while retrieving hostname data.",
            error: error instanceof Error ? error.message : String(error)
        });
    }
});

expressApp.post('/api/v1/status', validatePrincipal, async (req, res) => {
    const principal = getPrincipalFromHeaders(req.headers);
    const claims = await getClaimsFromPrincipal(principal);
    const veracodeOrganizationId = claims?.sub?.organizationId;
    const veracodeUserId = claims?.sub?.userId;
    const {hostName, organizationIds} = req.body;

    try {
        logger.info(`Processing request to fetch status for host: ${hostName} and organizationIds: ${organizationIds}`);

        const fetchedOrganizations = await getStatusByOrganizationIds(hostName, veracodeOrganizationId, veracodeUserId, organizationIds);
        res.status(HttpStatusCode.Ok).send(fetchedOrganizations);
    } catch (error) {
        const errorStr4 = error.stack || error.message || error;
        logger.error(`Failed to fetch organizations for the host ${hostName} by ${organizationIds} organizationIds ,Error : ${JSON.stringify(errorStr4)}`);
        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while fetching organizations.",
            error: error instanceof Error ? error.message : String(error),
        });
    }
});

expressApp.post('/api/v1/fetchOrganizations', validatePrincipal ,async (req, res) => {
    const principal = getPrincipalFromHeaders(req.headers);
    const claims = await getClaimsFromPrincipal(principal);
    const veracodeOrganizationId = claims?.sub?.organizationId;
    const veracodeUserId = claims?.sub?.userId;

    try {
        const {hostName, userPat, page, limit} = req.body;
        logger.info(`Processing request to fetch organizations for host: ${hostName}.`);

        const fetchedOrganizations = await getOrganizations(hostName, userPat, page, limit, veracodeOrganizationId, veracodeUserId);
        res.status(HttpStatusCode.Ok).send(fetchedOrganizations);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStr5 = error.stack || error.message || error;
        logger.error(`Failed to fetch organizations for the host ,Error: ${JSON.stringify(errorMessage)} : ${JSON.stringify(errorStr5)}`);

        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while fetching organizations.",
            error: errorMessage,
        });
    }
});

expressApp.post('/api/v1/validatePAT', validatePrincipal, async (req, res) => {
    try {
        const principal = getPrincipalFromHeaders(req.headers);
        const claims = await getClaimsFromPrincipal(principal);
        const veracodeOrganizationId = claims?.sub?.organizationId;
        const veracodeUserId = claims?.sub?.userId;
        const {hostName, token} = req.body;

        if (!hostName || !token) {
            logger.warn(`Missing required parameters: hostName or pat`);
            return res.status(HttpStatusCode.Ok).json({
                status: HttpStatusCode.BadRequest,
                message: "hostName and token are required.",
            });
        }

        logger.info(`Processing request to validate PAT for hostName: ${hostName}, veracodeOrganizationId: ${veracodeOrganizationId}, veracodeUserId: ${veracodeUserId}`);
        const result = await validatePAT(hostName, token, veracodeOrganizationId, veracodeUserId);

        res.status(HttpStatusCode.Ok).json(result);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStr6 = error.stack || error.message || error;
        logger.error(`Failed to validate PAT. Error: ${JSON.stringify(errorMessage)} : ${JSON.stringify(errorStr6)}`);

        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while validating PAT.",
            error: errorMessage,
        });
    }
});

//ToDo: remove it before going to production
expressApp.post('/api/v1/setupApp', validatePrincipal, async (req, res) => {
    const {appDetails} = req.body;

    await configAppForHost(appDetails);
    return res.status(HttpStatusCode.Ok).json({
        status: HttpStatusCode.Created
    });
});

expressApp.post('/api/v1/fetchAppDetailsByAuthCode', validatePrincipal, async (req, res) => {
    try {
        const principal = getPrincipalFromHeaders(req.headers);
        const claims = await getClaimsFromPrincipal(principal);
        const veracodeOrganizationId = claims?.sub?.organizationId;
        const veracodeUserId = claims?.sub?.userId;

        const {code, state, hostName, region} = req.body;
        const response = await fetchAppDetailsByAuthCode(hostName, code, state, veracodeOrganizationId, veracodeUserId, region);
        res.status(HttpStatusCode.Ok).send(response);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStr7 = error.stack || null;
        logger.error(`Failed to setup host error: ${JSON.stringify(errorMessage)} : ${JSON.stringify(errorStr7)}`);
        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while fetching app details.",
            error: errorMessage,
        });
    }
});

expressApp.put("/api/v1/updateCredentials", validatePrincipal, async(req,res)=>{
    const requestBody = req.body;
    logger.info(`Initiating process to update the credential for ${requestBody.hostName} host.`);

    if(!requestBody.hostName){
        logger.error(`hostName is required`);
        res.status(HttpStatusCode.Ok).send({status:HttpStatusCode.NotFound, message: "hostName is required"});
        return;
    }

    if(!requestBody.accessToken){
        logger.error(`PAT is required`);
        res.status(HttpStatusCode.Ok).send({status:HttpStatusCode.NotFound, message: "PAT is required"});
        return;
    }
    try {
        const principal = getPrincipalFromHeaders(req.headers);
        const claims = await getClaimsFromPrincipal(principal);
        const veracodeOrganizationId = claims?.sub?.organizationId;
        const veracodeUserId = claims?.sub?.userId;

        const updateResponse =  await updateOrganizationsCredentials(requestBody, veracodeOrganizationId, veracodeUserId);
        res.status(HttpStatusCode.Ok).send(updateResponse);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStr8 = error.stack || error.message || error;
        logger.error(`Unexpected error while updating the credentials, Error: ${JSON.stringify(errorMessage)}: ${JSON.stringify(errorStr8)}`);
        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while updating organizations secrets.",
            error: errorMessage,
        });
    }
});

expressApp.post('/api/v1/retry', async (req, res) => {
    try {
        let organizationData = {
            name: req.body.organizationName,
            path: req.body.organizationPath,
            appStatus: AppStatus.Installing,
            organizationId: req.body.organizationId,
            hostName: req.body.hostName
        };
        const response = await setupOrganizationForScan(organizationData);
        res.status(HttpStatusCode.Ok).send(response);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStr9 = error.stack || error.message || error;
        logger.error(`Failed to retry the installation. Error: ${JSON.stringify(errorMessage)} : ${JSON.stringify(errorStr9)}`);
        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while retrying the installation.",
            error: errorMessage,
        });
    }
});

expressApp.post('/api/v1/fetchGithubOrganizations', validatePrincipal, async (req,res) => {
    try{
        const {hostName, userPat, organizationType = 'all'} = req.body;
         const principal = getPrincipalFromHeaders(req.headers);
        const claims = await getClaimsFromPrincipal(principal);
        const veracodeOrganizationId = claims?.sub?.organizationId;
        const veracodeUserId = claims?.sub?.userId;
        logger.info(`Processing request to fetch organizations for veracodeOrganizationId: ${veracodeOrganizationId}, veracodeUserId: ${veracodeUserId}, organizationType: ${organizationType}`)
        const response = await fetchGithubOrganizations(hostName, userPat, veracodeOrganizationId, veracodeUserId, organizationType)
        res.status(HttpStatusCode.Ok).send(response);
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStr10 = error.stack || error.message || error;
        logger.error(`Failed to list organizations. Error: ${JSON.stringify(errorMessage)} : ${JSON.stringify(errorStr10)}`);
        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while listing organizations.",
            error: errorMessage,
            data: []
        });
    }
})

expressApp.post('/api/v1/executeScan', express.json(), async (req, res) => {
    const requestStartTime = Date.now();

    try {
        const {
            hostName,
            organizationId,
            installationId,
            repositoryName,
            repositoryId,
            repoFullPath,
        } = req.body || {};

        logger.info(`Received manual executeScan request: ${JSON.stringify({
            hostName: hostName || "missing",
            organizationId: organizationId || "missing",
            installationId: installationId || "missing",
            repositoryName: repositoryName || "missing",
            repositoryId: repositoryId || "missing",
            repoFullPath: repoFullPath || "missing",
        })}`);

        const result = await executeManualScan({
            hostName,
            organizationId,
            installationId,
            repositoryName,
            repositoryId,
            repoFullPath,
            headers: req.headers,
        });

        const durationMs = Date.now() - requestStartTime;

        logger.info(`Manual executeScan completed: ${JSON.stringify({
            status: result.status,
            message: result.message,
            repositoryName: result.data?.repositoryName,
            repositoryFullName: result.data?.repositoryFullName,
            branch: result.data?.branch,
            durationMs,
        })}`);

        return res.status(result.status || HttpStatusCode.Ok).json(result);

    } catch (error) {
        const durationMs = Date.now() - requestStartTime;
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;

        logger.error(
            `Unexpected error while processing executeScan request. DurationMs: ${durationMs}. Error: ${errorMessage}`,
            errorStack
        );

        return res.status(HttpStatusCode.InternalServerError).json({
            status: HttpStatusCode.InternalServerError,
            message: "Unexpected error while executing manual scan.",
            error: errorMessage,
        });
    }
});

expressApp.post('/api/v1/linkMarketplaceOrganizations', validatePrincipal, async (req, res) => {
    const principal = getPrincipalFromHeaders(req.headers);
    const claims = await getClaimsFromPrincipal(principal);
    const veracodeOrganizationId = claims?.sub?.organizationId;
    const veracodeUserId = claims?.sub?.userId;

    const { organizations, hostName } = req.body;

    logger.info(`[linkMarketplaceOrganizations] API Request received. organizations: ${JSON.stringify(organizations)}, veracodeOrgId: ${veracodeOrganizationId}, veracodeUserId: ${veracodeUserId}, hostName: ${hostName}`);

    try {
        const response = await linkMarketplaceOrganizations(organizations, veracodeOrganizationId, veracodeUserId, hostName);
        return res.status(HttpStatusCode.Ok).send(response);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`[linkMarketplaceOrganizations] Unexpected error in API. Error: ${errorMessage}, veracodeOrgId: ${veracodeOrganizationId}, veracodeUserId: ${veracodeUserId}`, error);
        return res.status(HttpStatusCode.Ok).send({
            status: HttpStatusCode.InternalServerError,
            message: 'Unexpected error while linking marketplace organizations',
            error: errorMessage
        });
    }
});

expressApp.post('/api/v1/uninstallOrganizations', validatePrincipal, async (req, res) => {
    const principal = getPrincipalFromHeaders(req.headers);
    const claims = await getClaimsFromPrincipal(principal);
    const veracodeOrganizationId = claims?.sub?.organizationId;
    const veracodeUserId = claims?.sub?.userId;

     const { organizations, hostName, token } = req.body;

    logger.info(`Processing request to uninstall organizations: ${JSON.stringify(organizations)}, veracodeOrgId: ${veracodeOrganizationId}, veracodeUserId: ${veracodeUserId}, hostName: ${hostName}`);

    try {
        const response = await uninstallOrganizations(hostName, organizations, token, veracodeOrganizationId, veracodeUserId);
        res.status(HttpStatusCode.Ok).send(response);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(`Failed to uninstall organization. Error: ${errorMessage}, veracodeOrgId: ${veracodeOrganizationId}, veracodeUserId: ${veracodeUserId}`, error);
        return res.status(HttpStatusCode.Ok).json({
            status: HttpStatusCode.InternalServerError,
            message: "Internal server error while uninstalling organization.",
            error: errorMessage,
        });
    }
});

expressApp.post('/api/v1/fetchRepositories', async (req, res) => {
    const {organizationId, existingRepositories} = req.body
    try {
      logger.info(`Received request to fetch repositories from Scheduled Service for organizationId: ${organizationId}.`);
        const response = await fetchAllRepositories(organizationId, existingRepositories);
        res.status(HttpStatusCode.Ok).send(response);
    } catch (error) {
        logger.error(`Unexpected error in getting repositories for organizationId: ${organizationId} : ${error instanceof Error ? error.message : String(error)}`);
        res.status(HttpStatusCode.Ok).json({status: HttpStatusCode.InternalServerError, message: `Failed to retrieve repositories`});
    }
});

// SCA Fix Completion Endpoint
const { handleFixCompletion } = require('./services/fix-completion-service');

expressApp.post('/api/fix-completed', express.json(), async (req, res) => {
    req.setTimeout(40000);

    const payload = req.body;

    logger.info(`[FIX_COMPLETED] Callback received: job=${payload?.fix_job_id}, workflow_run_id=${payload?.workflow_run_id}, status=${payload?.status}`);

    try {
        await handleFixCompletion(payload, res);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : '';
        const job_id = payload?.fix_job_id || 'unknown';

        const errorResponse = {
            status: HttpStatusCode.InternalServerError,
            message: 'Error processing fix completion callback',
            error: errorMessage,
            job_id: job_id,
            stacktrace: errorStack
        };

        logger.error(`[FIX_COMPLETED_ERROR] ${JSON.stringify(errorResponse)}`);

        if (!res.headersSent) {
            res.status(HttpStatusCode.InternalServerError).json(errorResponse);
        }
    }
});

// Global Express error handler
expressApp.use((err, req, res, next) => {
    logger.error(`Unhandled application error: ${err.stack || err.message || err}`);

    // Avoid crashing user journeys
    res.status(500).send({
        status: 500,
        message: 'Unexpected server error.',
        error: err
    });
});

process.on('uncaughtException', (err) => {
    logger.error(`Uncaught Exception: ${err.stack || err}`);
    // DO NOT exit — keep server running
});

process.on('unhandledRejection', (reason, promise) => {
    logger.error(`Unhandled Rejection at: ${promise}, reason: ${reason}`);
    // Continue running
});

// Start the server
expressApp.listen(appConfig().appPort, () => {
        logger.info(`GitHub server is running at: http://localhost:${appConfig().appPort}`);
        logger.info(`System locale: ${process.env.LANG || process.env.LANGUAGE || process.env.LC_ALL || process.env.LC_MESSAGES || 'Not set'}`);
        logger.info(`Logging level set to ${appConfig().logLevel}`);
    })
);

module.exports = expressApp;