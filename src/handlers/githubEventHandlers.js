const logger = require('../utils/logging')
const CryptoJS = require('crypto-js');
const { push } = require('./push');
const { pull } = require('./pull');
const { marketplacePurchase } = require('./marketplacePurchase');
const { completedRun } = require('./workflow-run');
const { getIssueHandler } = require('./issue-handler');
const { checkRun } = require('./check-run');
const { completedJob } = require('./workflow-job');
const { created, deleted, produceKafkaInstallationMessages} = require("./installation");
const EventAnalyticsService = require('../services/event-analytics-service');
const appConfig = require('../app-config');

const analyticsService = new EventAnalyticsService();

module.exports = async (eventHandler, headers) => {
    //This event occurs when there is activity relating to a GitHub App installation.
    //All GitHub Apps receive this event by default. We dont need to manually subscribe to this event.
    eventHandler.on(["installation.created", "installation.deleted", "installation_repositories.added", "installation_repositories.removed"], async (context) => {
        let handlerError = null;
        const action = context.payload.action;
        const installationId = context.payload.installation?.id;
        logger.info(`Installation event - action: ${action}, installationId: ${installationId}`);

        try {
            // Handle created/deleted specific logic
            if (action === 'created') {
                const accountLogin = context.payload.installation?.account?.login;
                const accountType = context.payload.installation?.account?.type;
                logger.info(`Installation.created - installationId: ${installationId}, account: ${accountLogin} (${accountType})`);
                created(context, headers);
            } else if (action === 'deleted') {
                const accountLogin = context.payload.installation?.account?.login;
                logger.info(`Installation.deleted - installationId: ${installationId}, account: ${accountLogin}`);
                deleted(context, headers);
            }

            await produceKafkaInstallationMessages(context.payload);
        } catch (error) {
            handlerError = error;
            logger.error(`Error in installation handler: ${error.message}`);
        }

        // Send analytics for created/deleted events only
        if (action === 'created' || action === 'deleted') {
            try {
                const organizationId = context.payload.organization?.id || context.payload.installation?.account?.id;
                const veracodeOrgId = await analyticsService.getCachedVeracodeOrgId(organizationId);
                console.log(`🔍 [INSTALLATION ANALYTICS] action: ${action}, organizationId: ${organizationId}, veracodeOrgId: ${veracodeOrgId || ''}`);
                await analyticsService.processGitHubWebhook('installation', context.payload, null, null, null, handlerError, false, veracodeOrgId);
            } catch (analyticsError) {
                logger.warn(`Analytics processing failed for installation.${action} event: ${analyticsError.message}`);
            }
        }
    });

    eventHandler.on('push', async context => {
        let handlerError = null;
        let veracodeScanConfigs = null;
        let triggerType = 'git'; // Default to git webhook
        try {
            try {
                push(context, headers);
            } catch (error) {
                handlerError = error;
                logger.error(`Error in push handler - will send analytics with error details: ${error.message}`);
            }

            // Always try to read config for analytics, even if handler failed
            try {
                const { readVeracodeConfigFile } = require('../utils/util');
                const owner = context.payload.repository.owner.login;
                const repo = context.payload.repository.name;
                const host = headers['x-github-enterprise-host'] || appConfig().github_hostName;
                veracodeScanConfigs = await readVeracodeConfigFile(
                    context.octokit,
                    context,
                    owner,
                    repo,
                    appConfig().defaultOrganisationRepositoryName,
                    host
                );
            } catch (configError) {
                logger.warn(`Failed to read veracode config for analytics: ${configError.message}`);
                veracodeScanConfigs = null;
            }

            // Trigger type determination:
            // - GitHub webhook push events: triggerType = 'git' (normal webhook)
            // - Scheduled scans: Come through scheduled-scan-service with appContext
            triggerType = 'git'; // GitHub webhook push events are always 'git' trigger type
        } finally {
            // ALWAYS send analytics, regardless of any errors above
            try {
                const organizationId = context.payload.organization?.id || context.payload.installation?.account?.id;
                const veracodeOrgId = await analyticsService.getCachedVeracodeOrgId(organizationId);
                console.log(`🔍 [PUSH ANALYTICS] organizationId: ${organizationId}, veracodeOrgId: ${veracodeOrgId || 'EMPTY'}`);
                await analyticsService.processGitHubWebhook('push', context.payload, veracodeScanConfigs, triggerType, null, handlerError, false, veracodeOrgId);
            } catch (analyticsError) {
                logger.error(`Analytics processing failed for push event: ${analyticsError.message}`);
            }
        }
    });

    eventHandler.on('pull_request', async context => {
        let handlerError = null;
        try {
            try {
                pull(context, headers);
            } catch (error) {
                handlerError = error;
                logger.error(`Error in pull_request handler - will send analytics with error details: ${error.message}`);
            }
        } catch (error) {
            logger.error(`Unexpected error in pull_request handler: ${error.message}`);
        }
        // Note: Analytics are sent from issue-handler.js ONLY when a dispatch is triggered
        // This ensures we only capture analytics for actionable PR events (with dispatch)
    });

    eventHandler.on('workflow_run.completed', async context => {
        let handlerError = null;
        try {
            completedRun(context, headers);
            // Note: Analytics are sent from check_run.completed handler instead
            // because workflow_run.completed has the veracode repo context, not the source repo
        } catch (error) {
            handlerError = error;
            logger.warn(`An error occurred in the workflow_run.completed handler - ${error}`);
        }
    });

    eventHandler.on('workflow_job.completed', async context => {
        let handlerError = null;
        try {
            completedJob(context, headers);
            // Note: Analytics are sent from check_run.completed handler instead
        } catch (error) {
            handlerError = error;
            logger.warn(`An error occurred in the workflow_job.completed handler - ${error}`);
        }
    });

    eventHandler.on(['issues.opened', 'issues.edited', 'issue_comment.created', 'issue_comment.edited'], async context => {
        let handlerError = null;
        try {
            getIssueHandler(context, headers);
        } catch (error) {
            handlerError = error;
            logger.warn(`An error occurred in the getIssueHandler handler - ${error}`);
        }
        // Note: Analytics are sent from issue-handler.js ONLY when a dispatch is triggered
        // This ensures we only capture analytics for actionable issue events (with dispatch)
    });

    eventHandler.on(["marketplace_purchase.purchased", "marketplace_purchase.cancelled", "marketplace_purchase.pending_change", "marketplace_purchase.pending_change_cancelled", "marketplace_purchase.changed"], async context => {
        let handlerError = null;
        try {
            marketplacePurchase(context);
        } catch (error) {
            handlerError = error;
            logger.warn(`An error occurred in the marketplace_purchase handler - ${error}`);
        }
        // Send analytics for marketplace events (with error details if handler failed)
        try {
            const organizationId = context.payload.organization?.id || context.payload.installation?.account?.id;
            const veracodeOrgId = await analyticsService.getCachedVeracodeOrgId(organizationId);
            analyticsService.processGitHubWebhook('marketplace_purchase', context.payload, null, null, null, handlerError, false, veracodeOrgId).catch(analyticsError => {
                logger.warn(`Analytics processing failed for marketplace_purchase event: ${analyticsError.message}`);
            });
        } catch (analyticsError) {
            logger.warn(`Analytics processing failed for marketplace_purchase event: ${analyticsError.message}`);
        }
    });

    eventHandler.on('check_run.completed', async context => {
        let handlerError = null;
        try {
            checkRun(context.payload);
        } catch (error) {
            handlerError = error;
            logger.warn(`An error occurred in the check_run handler - ${error}`);
        }
        // Send analytics for check_run.completed event ONLY for Veracode check runs
        // Note: check_run.completed has the correct source repository in payload.repository
        // whereas workflow_run.completed would have the veracode execution repo
        try {
            const checkRunName = context.payload.check_run?.name || '';
            const appId = context.payload.check_run?.check_suite?.app?.id;
            const appName = context.payload.check_run?.check_suite?.app?.name || '';
            const expectedAppId = process.env.APP_ID;

            const appIdMatches = appId && expectedAppId && appId === Number(expectedAppId);
            const SECRET_PASSPHRASE = process.env.SECRET_PASSPHRASE;
            const encryptedCheckRunName = SECRET_PASSPHRASE ? CryptoJS.AES.encrypt(checkRunName, SECRET_PASSPHRASE).toString() : '[ENCRYPTED]';
            const encryptedAppId = SECRET_PASSPHRASE && appId ? CryptoJS.AES.encrypt(String(appId), SECRET_PASSPHRASE).toString() : '[ENCRYPTED]';
            const encryptedOrgId = SECRET_PASSPHRASE && organizationId ? CryptoJS.AES.encrypt(String(organizationId), SECRET_PASSPHRASE).toString() : '[ENCRYPTED]';
            const encryptedVeracodeOrgId = SECRET_PASSPHRASE && veracodeOrgId ? CryptoJS.AES.encrypt(String(veracodeOrgId), SECRET_PASSPHRASE).toString() : '[ENCRYPTED]';
            console.log(`🔍 [CHECK_RUN ANALYTICS] checkRunName: ${encryptedCheckRunName}, appId: ${encryptedAppId}, organizationId: ${encryptedOrgId}, veracodeOrgId: ${encryptedVeracodeOrgId || 'EMPTY'}`);

            // Only send analytics for our Veracode scan check runs (match by app ID)
            if (appIdMatches) {
                const { readVeracodeConfigFile } = require('../utils/util');
                let veracodeScanConfigs = null;
                try {
                    const owner = context.payload.repository.owner.login;
                    const repo = context.payload.repository.name;
                    const host = headers['x-github-enterprise-host'] || appConfig().github_hostName;
                    veracodeScanConfigs = await readVeracodeConfigFile(
                        context.octokit,
                        context,
                        owner,
                        repo,
                        appConfig().defaultOrganisationRepositoryName,
                        host
                    );
                } catch (configError) {
                    logger.warn(`Failed to read veracode config for workflow_completed analytics: ${configError.message}`);
                    veracodeScanConfigs = null;
                }
                // Send one analytics event for this check_run completion (with error details if handler failed)
                // repository field contains the source repo (not veracode)
                const organizationId = context.payload.organization?.id || context.payload.installation?.account?.id;
                const veracodeOrgId = await analyticsService.getCachedVeracodeOrgId(organizationId);
                console.log(`🔍 [CHECK_RUN ANALYTICS] checkRunName: ${checkRunName}, appId: ${appId}, organizationId: ${organizationId}, veracodeOrgId: ${veracodeOrgId || 'EMPTY'}`);
                await analyticsService.processGitHubWebhook('workflow_completed', context.payload, veracodeScanConfigs, null, null, handlerError, false, veracodeOrgId);
            }
        } catch (analyticsError) {
            logger.warn(`Analytics processing failed for check_run.completed event: ${analyticsError.message}`);
        }
    });
};