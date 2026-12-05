# Managed HTTPS deployment feasibility

AWS Application Load Balancer is a documented candidate for the required managed Layer 7 ingress. The proposed deployment is a public HTTPS ALB across two public subnets, forwarding to an NGINX target on an ARM64 EC2 VM in the same VPC. Route traffic and health checks to the target from the load balancer security group. Keep PostgreSQL, Redis and FastAPI on private service networks. An initial single target is sufficient for the documented topology but has no application redundancy.

Evaluate Mumbai (`ap-south-1`) and an ARM64 Graviton instance after measuring the local workload and checking regional availability. Use an ACM certificate in the same region and a domain controlled by the project owner. Build and verify the target image architecture before deployment. Provide the persistent PostgreSQL volume and backups with a tested isolated restore path.

| Cost input | Estimate basis |
| --- | --- |
| Load balancer | Regional ALB-hours and load balancer capacity units from the published pricing table |
| Compute and data | Measured instance size, data volume, backup snapshots and retention |
| Connectivity | Public IPv4 address charges, data transfer, DNS, and any private-target outbound connectivity |

Provider selection, account, region, domain, target sizing, quote, and approved spending ceiling remain open. This is a feasibility assessment. Resource approval, deployment, and public verification occur after the local handover.

- [Application Load Balancer](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/introduction.html)
- [ALB security groups](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-update-security-groups.html)
- [Elastic Load Balancing pricing](https://aws.amazon.com/elasticloadbalancing/pricing/)
- [ARM64 Graviton instance family](https://aws.amazon.com/ec2/instance-types/t4/)
- [ACM public certificates](https://docs.aws.amazon.com/acm/latest/userguide/acm-public-certificates.html)

Use one browser worker on the development machine. Run local load tests separately from browser suites and give isolated Compose test projects distinct names.
