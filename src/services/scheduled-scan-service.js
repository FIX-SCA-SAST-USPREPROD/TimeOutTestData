const { HttpStatusCode } = require("axios");
const appConfig = require("../app-config");
const logger = require("../utils/logging");
const RestUtil = require("../utils/restUtil");

const updateScanStatusToScheduledService = async (orgId, installationId, buildStatus, repositoryId, repositoryName) => {
    try {
        const apiUrl = `${appConfig().commonBackendURL}${appConfig().updateScanStatusUri}`;

        const requestBody = {
            orgId,
            installationId,
            buildStatus,
            repositoryId,
            repositoryName
        };

        logger.info(`Calling complete-scan API: ${apiUrl} with the request body: ${JSON.stringify(requestBody)}`);

        const response = await RestUtil.post(apiUrl, requestBody);
        if (response.status === HttpStatusCode.Ok && response?.data?.status === HttpStatusCode.Ok)
            logger.info(`Complete-scan API call successful for orgId: ${orgId}, installationId: ${installationId}, buildStatus: ${buildStatus}, repoId: ${repositoryId}`);
        else
            logger.error(`Complete-scan API call failed for orgId: ${orgId}, installationId: ${installationId}, buildStatus: ${buildStatus}, repoId: ${repositoryId}, response: ${JSON.stringify(response)}, error: ${response?.data?.message || 'Unknown error'}.`);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`Unexpected error calling complete-scan API for orgId: ${JSON.stringify(orgId)}, installationId: ${JSON.stringify(installationId)}, buildStatus: ${JSON.stringify(buildStatus)}, repoId: ${JSON.stringify(repositoryId)} error: ${JSON.stringify(errorMessage)}`, error);
    }
}

const syncInstallationManager = async (organizationName,  organizationId, installationId, veracodeOrgId, veracodeUserId, scmProvider ) => {
    try {
        const apiUrl = `${appConfig().commonBackendURL}${appConfig().installationManagerUri}`;
        const requestBody = {
            scmNamespace: organizationName,
            scmNamespaceId: organizationId,
            installationId,
            scmProvider,
            veracodeOrgId,
            veracodeUserId
        };

        logger.info(`Calling installation-manager API: ${apiUrl} with the request body: ${JSON.stringify(requestBody)}`);

        const response = await RestUtil.post(apiUrl, requestBody);

        if (response.status === 200) {
            logger.info(`Installation-manager API call successful for organizationName: ${organizationName}, installationId: ${installationId}, veracodeOrgId: ${veracodeOrgId}, veracodeUserId: ${veracodeUserId} for the provider: ${scmProvider}`);
        } else {
            logger.error(
                `Installation-manager API call failed for organizationName: ${organizationName}, installationId: ${installationId}, veracodeOrgId: ${veracodeOrgId}, veracodeUserId: ${veracodeUserId} for the provider: ${scmProvider} error: ${response.data.message || 'Unknown error'}.`
            );
        }

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`Unexpected error calling installation-manager API for organizationName: ${JSON.stringify(organizationName)}, installationId: ${JSON.stringify(installationId)}, veracodeOrgId: ${JSON.stringify(veracodeOrgId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)} for the provider: ${JSON.stringify(scmProvider)} error: ${JSON.stringify(errorMessage)}`, error);
    }
};

const syncUninstallationManager = async (organizationName,  organizationId, installationId, veracodeOrgId, veracodeUserId, scmProvider ) => {
    try {
        const apiUrl = `${appConfig().commonBackendURL}${appConfig().uninstallationManagerUri}`;
        const requestBody = {
            scmNamespace: organizationName,
            scmNamespaceId: organizationId,
            installationId,
            scmProvider,
            veracodeOrgId,
            veracodeUserId
        };

        logger.info(`Calling uninstallation-manager API: ${apiUrl} with the request body: ${JSON.stringify(requestBody)}`);

        const response = await RestUtil.post(apiUrl, requestBody);

        if (response.status === 200) {
            logger.info(`Uninstallation-manager API call successful for organizationName: ${organizationName}, installationId: ${installationId}, veracodeOrgId: ${veracodeOrgId}, veracodeUserId: ${veracodeUserId} for the provider: ${scmProvider}`);
        } else {
            logger.error(
                `Uninstallation-manager API call failed for organizationName: ${organizationName}, installationId: ${installationId}, veracodeOrgId: ${veracodeOrgId}, veracodeUserId: ${veracodeUserId} for the provider: ${scmProvider} error: ${response.data.message || 'Unknown error'}.`
            );
        }

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`Unexpected error calling uninstallation-manager API for organizationName: ${JSON.stringify(organizationName)}, installationId: ${JSON.stringify(installationId)}, veracodeOrgId: ${JSON.stringify(veracodeOrgId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)} for the provider: ${JSON.stringify(scmProvider)} error: ${JSON.stringify(errorMessage)}`, error);
    }
};

module.exports = {
    updateScanStatusToScheduledService,
    syncInstallationManager,
    syncUninstallationManager
};