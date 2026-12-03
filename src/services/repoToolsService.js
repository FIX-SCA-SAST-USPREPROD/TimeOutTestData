const RestUtil = require("../utils/restUtil");
const appConfig = require("../app-config");
const logger = require('../utils/logging');
const { HttpStatusCode } = require("axios");

const health = async () => {
    try {
        const apiUrl = `${appConfig().repoToolsCiServiceUrl}/health`;

        logger.info(`Calling Repo-tools health API: ${apiUrl}`);

        const response = await RestUtil.get(apiUrl);

        if (response.status === 200) {
            logger.info(`Repo-tools health API call successful`);
        } else {
            logger.error(
                `Repo-tools health API call failed`
            );
        }

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`Unexpected error calling repo-tools health API error: ${errorMessage}`, error);
    }
};

const LinkOrganizationToRepoTools = async (scmAppIds, accessToken, headers) => {
    const appIds = Array.isArray(scmAppIds) ? scmAppIds : [scmAppIds];
    logger.info(`[LinkOrganizationToRepoTools] START - Linking SCM Apps with Veracode organization. scmAppIds: ${JSON.stringify(appIds)}, count: ${appIds.length}`);

    try {
        let apiUrl = `${appConfig().repoToolsCiServiceUrl}${appConfig().orgsUri}`;

        // Add accessToken as query parameter
        if (accessToken) {
            apiUrl += `?${GH_TOKEN_HEADER}=${encodeURIComponent(accessToken)}`;
        }

        const requestBody = {
            scmAppIds: appIds,
            isLinkAcknowledged: true
        };

        logger.debug(`[LinkOrganizationToRepoTools] Request URL: ${apiUrl}`);

        const response = await RestUtil.post(apiUrl, requestBody, headers);

        const responseMessage = response?.data?.message || (response.status === HttpStatusCode.Ok ? 'Successfully linked organization(s)' : 'Unknown error');

        if (response.status === HttpStatusCode.Ok) {
            logger.info(`[LinkOrganizationToRepoTools] SUCCESS - Organization(s) linking completed. scmAppIds: ${JSON.stringify(appIds)}, message: ${JSON.stringify(responseMessage)}`);
            return {
                status: response.status,
                message: responseMessage
            };
        } else {
            logger.error(`[LinkOrganizationToRepoTools] FAILED - Organization(s) linking failed. scmAppIds: ${JSON.stringify(appIds)}, status: ${response.status}, message: ${JSON.stringify(responseMessage)}`);
            return {
                status: response.status,
                message: `Failed to link organization(s): ${responseMessage}`
            };
        }
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`[LinkOrganizationToRepoTools] EXCEPTION - Unexpected error during organization(s) linking. scmAppIds: ${JSON.stringify(Array.isArray(scmAppIds) ? scmAppIds : [scmAppIds])}, error: ${errorMessage}`, error);
        return {
            status: HttpStatusCode.InternalServerError,
            message: 'Unexpected error while linking organization(s)',
            error: errorMessage
        };
    }
};

const CreateAndLinkScmApplications = async (organizations, headers) => {
    logger.info(`[CreateAndLinkScmApplications] START - Creating and linking SCM Applications. Count: ${organizations.length}`);

    try {
        const apiUrl = `${appConfig().repoToolsCiServiceUrl}/link/scmApplications/create-and-link`;

        const scmApps = organizations.map(org => ({
            scm: 'GITHUB',
            scmAppInstallId: org.scmAppInstallId,
            scmOrgId: org.scmOrgId,
            scmOrgName: org.scmOrgName
        }));

        const requestBody = {
            scmApps: scmApps,
            isLinkAcknowledged: true
        };

        logger.debug(`[CreateAndLinkScmApplications] Request URL: ${apiUrl}, Payload: ${JSON.stringify(requestBody)}`);

        const response = await RestUtil.post(apiUrl, requestBody, headers);

        const responseMessage = response?.data?.message || (response.status === HttpStatusCode.Ok ? 'Successfully created and linked SCM applications' : 'Unknown error');

        if (response.status === HttpStatusCode.Ok) {
            logger.info(`[CreateAndLinkScmApplications] SUCCESS - SCM Applications created and linked. Count: ${organizations.length}, message: ${JSON.stringify(responseMessage)}`);
            return {
                status: response.status,
                message: responseMessage,
                data: response?.data
            };
        } else {
            logger.error(`[CreateAndLinkScmApplications] FAILED - Creating and linking SCM Applications failed. Count: ${organizations.length}, status: ${response.status}, message: ${JSON.stringify(responseMessage)}`);
            return {
                status: response.status,
                message: `Failed to create and link SCM applications: ${responseMessage}`
            };
        }
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`[CreateAndLinkScmApplications] EXCEPTION - Unexpected error during SCM Applications creation and linking. Count: ${organizations.length}, error: ${errorMessage}`, error);
        return {
            status: HttpStatusCode.InternalServerError,
            message: 'Unexpected error while creating and linking SCM applications',
            error: errorMessage
        };
    }
};

module.exports = {
    health,
    LinkOrganizationToRepoTools,
    CreateAndLinkScmApplications
};